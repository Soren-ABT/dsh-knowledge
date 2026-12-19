/**
 * HTTP authentication and per-user ACL integration tests.
 *
 * The service runs against the JSON mock AD backend; no domain controller is
 * required. The tests exercise login/logout/status, permission separation,
 * document-list/search/citation filtering and the shared-base bypass.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import { tokenFromCookie } from '../src/knowledge/auth/session.js'
import { CHAT_PROMPT_PATH, promptReaderCookie, verifyChatReader } from '../src/knowledge/auth/chat-reader.js'
import { IndexClient } from '../src/bridge.js'
import { serveIndex } from '../src/tool-knowledge/index-channel.js'
import { indexHandler } from '../src/tool-knowledge/index-host.js'
import { observeChatReader } from '../src/tool-knowledge/chat-reader-admission.js'
import type { ResearchTurn } from '../src/tool-knowledge/research.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import type { Config } from '../src/knowledge/config.js'
import { FakeTable } from './helpers/memory-kv-table.js'
import { makeCompressedDocx } from './helpers/compressed-docs.js'
import type { Store } from '../src/knowledge/store.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.unstubAllEnvs()
  while (cleanups.length > 0) await cleanups.pop()!()
})

interface Envelope<T> { ok: boolean; value?: T; error?: { code: string; message: string } }

function fakeWebServer() {
  return {
    host: '127.0.0.1',
    register() { return () => undefined },
  }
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
    ...patch,
  } as unknown as Config
}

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

async function mountService(patch: Partial<Config>): Promise<KnowledgeService> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-auth-http-store-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  await ctx.plugin(KnowledgeService, config({ ...patch, chunkStorePath: join(dir, 'chunks.sqlite') }))
  const service = ctx.get('knowledge') as unknown as KnowledgeService
  await service.whenReady()
  return service
}

async function startServer(service: KnowledgeService): Promise<string> {
  const route = knowledgeRoute(service)
  if (route.kind !== 'prefix') throw new Error('expected prefix route')
  const server = createServer((req, res) => { void route.handler(req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('missing server address')
  cleanups.push(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
  })
  return `http://127.0.0.1:${address.port}/knowledge`
}

async function call(
  root: string,
  method: string,
  path: string,
  options: { body?: unknown; cookie?: string } = {},
): Promise<{ status: number; body: Envelope<unknown>; headers: Headers }> {
  const response = await fetch(`${root}${path}`, {
    method,
    headers: {
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(method !== 'GET' ? { 'x-dsh-knowledge-management': '1' } : {}),
      ...(options.cookie !== undefined ? { cookie: options.cookie } : {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  })
  let body: Envelope<unknown>
  try {
    body = await response.json() as Envelope<unknown>
  } catch {
    body = { ok: false, error: { code: 'non_json', message: 'non-JSON response' } }
  }
  return { status: response.status, body, headers: response.headers }
}

function cookieOf(headers: Headers): string {
  const set = headers.getSetCookie()[0]
  if (set === undefined) throw new Error('missing Set-Cookie')
  return set.split(';')[0]!
}

/** Raw HTTP call so a test can forge the Host header (fetch always rewrites it). */
function rawCall(root: string, path: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  const url = new URL(root)
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: url.hostname,
      port: url.port,
      path: `${url.pathname}${path}`,
      method: 'GET',
      headers,
    }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

async function login(root: string, username: string, password: string): Promise<string> {
  const response = await call(root, 'POST', '/auth/login', { body: { username, password } })
  expect(response.status, JSON.stringify(response.body)).toBe(200)
  return cookieOf(response.headers)
}

async function bindSource(service: KnowledgeService, documentId: string, sourcePath: string, bytes: Buffer): Promise<void> {
  const store = (service as unknown as { store: Store }).store
  const current = store.getDocument(documentId)
  if (current === undefined) throw new Error('missing document')
  await store.putDocument({
    ...current,
    sourcePath,
    sourceHash: createHash('sha256').update(bytes).digest('hex'),
  })
}

async function adFixture(approvedRoot = '/srv/kb'): Promise<{
  service: KnowledgeService
  root: string
  engineeringBaseId: string
  hrBaseId: string
  pubId: string
  secretId: string
  noteId: string
  hrId: string
}> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-auth-http-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const users = join(dir, 'users.json')
  const policy = join(dir, 'policy.json')
  await writeFile(users, JSON.stringify({
    users: {
      alice: { password: 'alice-pw', groups: ['KB-Readers', 'Engineering'], paths: ['Engineering', 'Engineering/pub.md'] },
      editor: { password: 'editor-pw', groups: ['KB-Readers', 'KB-Settings'], paths: ['**'] },
      bob: { password: 'bob-pw', groups: ['KB-Readers', 'KB-Admins'], paths: ['**'] },
      carol: { password: 'carol-pw', groups: ['KB-Readers'], paths: ['**'] },
      operator: { password: 'operator-pw', groups: ['KB-Readers', 'KB-Sync'], paths: ['Engineering', 'Engineering/**'] },
      limited: { password: 'limited-pw', groups: ['KB-Sync'], paths: ['Engineering', 'Engineering/allowed.md'] },
      dave: { password: 'dave-pw', groups: ['KB-Sync'], paths: ['Engineering', 'Engineering/**'] },
      erin: { password: 'erin-pw', groups: ['KB-Models'], paths: ['**'] },
    },
  }))
  await writeFile(policy, JSON.stringify({
    read: ['KB-Readers'], settings: ['KB-Admins', 'KB-Settings'], sync: ['KB-Admins', 'KB-Sync'], models: ['KB-Admins', 'KB-Models'], policy: ['KB-Admins'],
  }))
  const service = await mountService({
    authMode: 'ad',
    adBackend: 'mock',
    adMockFile: users,
    adGroupPolicyFile: policy,
  })
  const engineering = await service.createBase({
    name: 'Engineering',
    config: { smb: { server: 'dc1.kb.example', share: 'Data', prefix: 'Engineering', localRoot: approvedRoot, verifyFiles: true } },
  })
  const hr = await service.createBase({
    name: 'HR',
    config: { smb: { server: 'dc1.kb.example', share: 'Data', prefix: 'HR', localRoot: '/srv/hr', verifyFiles: true } },
  })
  const pubBytes = Buffer.from('needle public alpha')
  const secretBytes = Buffer.from('needle secret beta')
  const noteBytes = Buffer.from('needle note gamma')
  const hrBytes = Buffer.from('needle salaries confidential')
  const pub = await service.addFileDocument({ baseId: engineering.id, fileName: 'pub.md', contentBase64: pubBytes.toString('base64') })
  const secret = await service.addFileDocument({ baseId: engineering.id, fileName: 'secret.md', contentBase64: secretBytes.toString('base64') })
  const note = await service.addTextDocument({ baseId: engineering.id, title: 'note', content: noteBytes.toString('utf8') })
  const hrDoc = await service.addFileDocument({ baseId: hr.id, fileName: 'salaries.md', contentBase64: hrBytes.toString('base64') })
  await service.waitForIdle()
  await bindSource(service, pub.id, '/srv/kb/pub.md', pubBytes)
  await bindSource(service, secret.id, '/srv/kb/secret.md', secretBytes)
  await bindSource(service, hrDoc.id, '/srv/hr/salaries.md', hrBytes)
  const root = await startServer(service)
  return {
    service, root,
    engineeringBaseId: engineering.id,
    hrBaseId: hr.id,
    pubId: pub.id,
    secretId: secret.id,
    noteId: note.id,
    hrId: hrDoc.id,
  }
}

describe('base export HTTP', () => {
  it('rejects malformed export IDs before starting an operation', async () => {
    const { service, root } = await adFixture()
    const { id } = await service.createBase({ name: 'Invalid export request' })
    const cookie = await login(root, 'bob', 'bob-pw')
    const start = vi.spyOn(service, 'exportBase').mockRejectedValue(new Error('unexpected export'))
    for (const exportId of [null, 42, false, {}, ['example-export-0002']]) {
      const result = await call(root, 'POST', '/bases/' + id + '/export', { cookie, body: { directory: '/unused', exportId } })
      expect(result.status).toBe(400)
      expect(result.body.error?.code).toBe('invalid_request')
    }
    expect(start).not.toHaveBeenCalled()
  })

  it('records an operator cancellation as cancelled in the receipt and HTTP response', async () => {
    const { service, root } = await adFixture()
    const { id } = await service.createBase({ name: 'Cancel' })
    const cookie = await login(root, 'bob', 'bob-pw')
    const directory = await mkdtemp(join(tmpdir(), 'kb-cancel-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const path = '/bases/' + id + '/export'
    const operationId = 'example-cancel-0001'
    const exportId = 'example-export-0002'
    const internal = service as unknown as { pauseLocked(): Promise<unknown> }
    const pause = internal.pauseLocked.bind(service)
    vi.spyOn(internal, 'pauseLocked').mockImplementationOnce(async () => {
      const reply = await call(root, 'POST', path + '/cancel', { cookie, body: { exportId } })
      expect(reply.body.value).toEqual({ cancelled: true })
      return pause()
    })
    const result = await call(root, 'POST', path, { cookie, body: { directory, operationId, exportId } })
    expect(result.status).toBe(409)
    expect(result.body.error?.code).toBe('export_cancelled')
    const receipt = await call(root, 'GET', '/operations/' + operationId, { cookie })
    expect(receipt.body.value).toMatchObject({ state: 'cancelled', code: 'export_cancelled', status: 409 })
    expect(service.processingStatus().paused).toBe(false)
  })

  it('requires settings and read permission before writing an archive and keeps an operation receipt', async () => {
    const { service, root } = await adFixture()
    const base = await service.createBase({ name: 'Archive' })
    const path = '/bases/' + base.id + '/export'
    const directory = await mkdtemp(join(tmpdir(), 'kb-exports-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const cookie = await login(root, 'alice', 'alice-pw')
    expect((await call(root, 'POST', path, { cookie, body: { directory } })).status).toBe(403)
    const admin = await login(root, 'bob', 'bob-pw')
    expect((await call(root, 'POST', path + '/estimate', { cookie: admin, body: {} })).status).toBe(200)
    const operationId = 'example-export-0001'
    const response = await call(root, 'POST', path, { cookie: admin, body: { directory, operationId } })
    expect(response.body).toMatchObject({ ok: true, value: { path: expect.stringMatching(/[.]tar[.]7z$/), documents: 0 } })
    const receipt = await call(root, 'GET', '/operations/' + operationId, { cookie: admin })
    expect(receipt.body).toMatchObject({ value: { state: 'completed', result: response.body.value } })
  })
})

describe('HTTP authentication (local mode)', () => {
  it('keeps a non-shared SMB library out of delegated chat without a directory identity', async () => {
    const service = await mountService({ authMode: 'local' })
    const publicBase = await service.createBase({ name: 'Public' })
    const smb = { server: 'dc1.kb.example', share: 'Data', localRoot: '/srv/kb' }
    const restricted = await service.createBase({ name: 'Restricted', config: { smb } })
    const shared = await service.createBase({ name: 'Shared', config: { smb, shared: true } })
    const user = { id: 'reader', name: 'Reader', kind: 'local', groups: [], permissions: ['read'] } as const
    const visible = await service.modelBasesFor(user, [publicBase.id, restricted.id, shared.id], new AbortController().signal)
    expect(visible.map(base => base.id).sort()).toEqual([publicBase.id, shared.id].sort())
  })

  it('bootstraps the admin password, signs in, enforces permissions and logs out', async () => {
    const service = await mountService({ authMode: 'local' })
    const root = await startServer(service)

    const initial = await call(root, 'GET', '/auth/status')
    expect(initial.status).toBe(200)
    expect(initial.body.value).toMatchObject({ mode: 'local', signedIn: false, bootstrap: true })

    // No session: protected routes are closed, including base creation.
    expect((await call(root, 'GET', '/bases')).status).toBe(401)
    expect((await call(root, 'POST', '/bases', { body: { name: 'x' } })).status).toBe(401)

    // Anonymous bodies are rejected before they are buffered: even a body over
    // the signed-in control limit answers 401, never a body-size error.
    const anonymousBig = await call(root, 'POST', '/search', { body: { query: 'needle', padding: 'x'.repeat(3 * 1024 * 1024) } })
    expect(anonymousBig.status).toBe(401)

    // Password validation is a client error, not a server fault.
    const weak = await call(root, 'POST', '/auth/password', { body: { password: 'short' } })
    expect(weak.status).toBe(400)
    expect(weak.body.error?.code).toBe('invalid_request')

    const setupToken = service.bootstrapSetupToken()
    expect(setupToken).toBeDefined()
    const unguarded = await call(root, 'POST', '/auth/password', { body: { password: 'a sufficiently long password' } })
    expect(unguarded.status).toBe(403)
    expect(unguarded.body.error?.code).toBe('setup_token_required')
    const proxied = await fetch(`${root}/auth/password`, {
      method: 'POST',
      headers: { 'x-dsh-knowledge-management': '1', 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
      body: JSON.stringify({ password: 'a sufficiently long password', setupToken }),
    })
    expect(proxied.status).toBe(403)
    const created = await call(root, 'POST', '/auth/password', { body: { password: 'a sufficiently long password', setupToken } })
    expect(created.status).toBe(200)
    expect(created.body.value).toMatchObject({ mode: 'local', signedIn: true, bootstrap: false })
    const cookie = cookieOf(created.headers)
    const cookieParts = created.headers.getSetCookie()[0]!.toLowerCase().split('; ')
    expect(cookieParts).toContain('httponly')
    expect(cookieParts).toContain('samesite=strict')
    // A plain-HTTP loopback panel keeps working; the bearer cookie is only
    // marked Secure when TLS (or a trusted local TLS proxy) was used.
    expect(cookieParts).not.toContain('secure')

    const forwarded = await fetch(`${root}/auth/login`, {
      method: 'POST',
      headers: { 'x-dsh-knowledge-management': '1', 'content-type': 'application/json', 'x-forwarded-proto': 'https' },
      body: JSON.stringify({ password: 'a sufficiently long password' }),
    })
    expect(forwarded.status).toBe(200)
    expect(forwarded.headers.getSetCookie()[0]!.toLowerCase().split('; ')).toContain('secure')

    // Unauthenticated credential routes cap the body far below the upload
    // ceiling, so a remote caller cannot make the process buffer 128 MiB.
    const hugeLogin = await call(root, 'POST', '/auth/login', { body: { username: 'x', password: 'x'.repeat(32 * 1024) } })
    expect(hugeLogin.status).toBe(400)
    expect(hugeLogin.body.error?.code).toBe('invalid_request')

    expect((await call(root, 'GET', '/bases', { cookie })).status).toBe(200)
    const base = await call(root, 'POST', '/bases', { cookie, body: { name: 'local-docs' } })
    expect(base.status, JSON.stringify(base.body)).toBe(200)
    const baseId = (base.body.value as { id: string }).id

    // Control bodies are small; only upload routes keep the big allowance.
    const bigSearch = await call(root, 'POST', '/search', {
      cookie,
      body: { query: 'needle', titleExcludes: 'x'.repeat(3 * 1024 * 1024) },
    })
    expect(bigSearch.status).toBe(400)
    expect(bigSearch.body.error?.code).toBe('invalid_request')

    const bigUpload = await call(root, 'POST', `/bases/${baseId}/files-batch`, {
      cookie,
      body: {
        files: [{ fileName: 'small.md', contentBase64: Buffer.from('# small\n').toString('base64') }],
        // Padding proves the upload allowance is still the large one: the body
        // exceeds the 2 MiB control limit and the file itself stays tiny.
        padding: 'x'.repeat(3 * 1024 * 1024),
      },
    })
    expect(bigUpload.status, JSON.stringify(bigUpload.body).slice(0, 300)).toBe(200)
    await service.waitForIdle()

    await call(root, 'POST', '/auth/logout', { cookie, body: {} })
    expect((await call(root, 'GET', '/bases', { cookie })).status).toBe(401)

    const wrong = await call(root, 'POST', '/auth/login', { body: { password: 'wrong password' } })
    expect(wrong.status).toBe(401)
    const signedIn = await call(root, 'POST', '/auth/login', { body: { password: 'a sufficiently long password' } })
    expect(signedIn.status).toBe(200)
    expect(signedIn.body.value).toMatchObject({ signedIn: true, canConfigure: true })
  })
})

describe('HTTP authentication and ACLs (AD mock)', () => {
  it.runIf(process.platform !== 'win32')('binds split retrieval to the signed-in reader and withholds revoked evidence', async () => {
    vi.stubEnv('DSH_KNOWLEDGE_CHAT_READERS', '1')
    const origin = 'https://kb.example'
    vi.stubEnv('DSH_KNOWLEDGE_PUBLIC_ORIGIN', origin)
    const { root, service, engineeringBaseId, hrBaseId, pubId, secretId } = await adFixture()
    const directory = await mkdtemp(join(tmpdir(), 'kb-reader-'))
    const path = join(directory, 'index.sock')
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const ctx = new Context()
    ctx.provide('knowledge', service)
    const stop = await serveIndex(path, indexHandler(ctx))
    cleanups.push(stop)
    const client = new IndexClient(path, origin)
    cleanups.push(async () => client.dispose())
    const signal = AbortSignal.timeout(20_000)
    const publicBase = await service.createBase({ name: 'Public' })
    const privateBase = await service.createBase({ name: 'Alice only', config: { ownerId: 'alice', shared: false } })
    await service.setConfig({ autoRetrieve: true, autoRetrieveMode: 'every' })
    const signIn = async (username: string) => {
      const result = await call(root, 'POST', '/auth/login', { body: { username, password: username + '-pw' } })
      expect(result.status).toBe(200)
      const [session, ticket] = result.headers.getSetCookie()
      expect(session).toContain('Path=/knowledge')
      expect(ticket).toContain('Path=' + CHAT_PROMPT_PATH)
      expect(ticket).toContain('HttpOnly')
      expect(ticket).toContain('SameSite=Strict')
      expect(ticket).toContain('Secure')
      expect(ticket).toContain('Max-Age=300')
      const delegate = promptReaderCookie(ticket)
      expect(delegate).toBeDefined()
      expect(delegate).not.toBe(tokenFromCookie(session))
      return { delegate, ticket, cookie: cookieOf(result.headers) }
    }
    const alice = await signIn('alice')
    const bob = await signIn('bob')
    const issued = await call(root, 'POST', '/auth/chat-reader', { cookie: alice.cookie })
    expect(issued.status).toBe(204)
    expect(promptReaderCookie(issued.headers.getSetCookie()[0])).toBe(alice.delegate)
    expect((await call(root, 'POST', '/auth/chat-reader', { cookie: alice.ticket })).status).toBe(401)
    const readerFor = observeChatReader(ctx, origin)
    const message = { source: { kind: 'user', rpcId: 'fixture-prompt' } }
    const other = { source: { kind: 'user', rpcId: 'fixture-other' } }
    const admitted = (requestOrigin: string, cookie: string, prompt: object) =>
      ctx.waterfall('connection/request', { method: 'POST', url: CHAT_PROMPT_PATH, headers: { origin: requestOrigin, cookie } } as never,
        {} as never, async () => {
          await Promise.resolve()
          ctx.emit({} as never, 'agent/inbox/inserted', { agent: { id: 'alice-session' }, message: prompt } as never)
        })
    await Promise.all([admitted(origin, alice.ticket, message), admitted('https://other.example', bob.ticket, other)])
    expect(readerFor('bob-session', [message])).toBeUndefined()
    expect(readerFor('alice-session', [other])).toBeUndefined()
    expect(readerFor('alice-session', [message, other])).toBeUndefined()
    const boundReader = readerFor('alice-session', [message])
    expect(boundReader).toBe(alice.delegate)
    expect(readerFor('alice-session', [message])).toBeUndefined()
    const cancel = vi.fn()
    await client.watch('alice-session', 'alice-message', 'fixture-prompt', cancel, boundReader)
    await client.watch('bob-session', 'bob-message', undefined, vi.fn(), bob.delegate)
    await client.watch('service-session', 'service-message', undefined, vi.fn())
    await expect(client.watch('invalid-reader', 'message', undefined, vi.fn(), 'a'.repeat(43))).rejects.toThrow()
    const request = (reader: string, args: Record<string, unknown>) => client.request(reader + '-session', signal, args)
    const bases = (reader: string) => request(reader, { kind: 'bases' })
    expect(await bases('alice')).toMatchObject({ totalItems: 3, bases: expect.arrayContaining([
      expect.objectContaining({ id: publicBase.id }),
      expect.objectContaining({ id: privateBase.id }),
      expect.objectContaining({ id: engineeringBaseId, documentCount: 2 }),
    ]) })
    expect(await bases('bob')).toMatchObject({ totalItems: 3, bases: expect.arrayContaining([
      expect.objectContaining({ id: hrBaseId }),
      expect.objectContaining({ id: engineeringBaseId, documentCount: 3 }),
    ]) })
    expect(await bases('service')).toMatchObject({ totalItems: 1, bases: [{ id: publicBase.id }] })
    expect(await request('alice', { kind: 'documents', baseId: engineeringBaseId })).toMatchObject({
      totalItems: 2, documents: expect.arrayContaining([expect.objectContaining({ id: pubId })]),
    })
    expect(JSON.stringify(await request('alice', { kind: 'bases', baseId: engineeringBaseId }))).not.toContain(secretId)
    await expect(request('bob', { kind: 'documents', baseId: privateBase.id })).rejects.toThrow()
    expect(await request('alice', { kind: 'search', query: 'needle', baseIds: [engineeringBaseId] })).toContain('needle public alpha')
    expect(await request('alice', { kind: 'search', query: 'needle', baseIds: [engineeringBaseId] })).not.toContain('secret beta')
    expect(await request('alice', { kind: 'read', documentId: secretId, index: 0 })).toBe('No matching passages.')
    expect(await request('alice', { kind: 'read', documentId: 'unknown-id', index: 0 })).toBe('No matching passages.')
    expect(await request('bob', { kind: 'read', documentId: secretId, index: 0 })).toContain('secret beta')
    expect(await request('alice', { kind: 'context', text: 'needle secret beta' })).toBeNull()
    expect(JSON.stringify(await request('bob', { kind: 'context', text: 'needle secret beta' }))).toContain('secret beta')
    const backend = service.auth.backend!
    const checkAccess = backend.checkAccess.bind(backend)
    let revoked = false
    const directoryAccess = vi.spyOn(backend, 'checkAccess').mockImplementation(async (ticket, probes, abort) => {
      const answers = await checkAccess(ticket, probes, abort)
      return answers.map((allowed, index) => allowed && !(revoked && probes[index]?.parts.includes('secret.md')))
    })
    await service.setConfig({ researchPlacement: 'harness' })
    const planner = vi.fn(async (turn: ResearchTurn) => {
      if (!turn.plan.length) return { name: 'search_library', args: { query: 'needle secret beta', plan: ['Find policy'] } }
      expect(turn.evidence.some((row: { text: string }) => row.text.includes('secret beta'))).toBe(true)
      revoked = true
      return { name: 'finish_research', args: { gaps: ['Check finished'], findings: [] } }
    })
    await expect(client.execute({ question: 'What is the secret policy?', baseId: engineeringBaseId }, 'bob-session',
      signal, async () => true, planner, vi.fn())).rejects.toThrow('Research stopped on the indexing server')
    expect(planner).toHaveBeenCalledTimes(2)
    expect(await request('bob', { kind: 'read', documentId: secretId, index: 0 })).toBe('No matching passages.')
    directoryAccess.mockRestore()
    vi.stubEnv('DSH_KNOWLEDGE_REQUIRE_READER', '1')
    expect(await client.usage(signal)).toBe('')
    await expect(bases('service')).rejects.toThrow()
    await expect(client.watch('anonymous-reader', 'message', undefined, vi.fn())).rejects.toThrow()
    vi.stubEnv('DSH_KNOWLEDGE_INDEXER_ONLY', '1')
    await client.watch('indexer-only', 'message', undefined, vi.fn(), bob.delegate)
    const confirm = vi.fn(async () => true)
    const forced = await client.execute({ question: 'Find policy' }, 'indexer-only', signal, confirm, planner, vi.fn())
    expect(forced).toMatchObject({ status: 'unavailable', gaps: [expect.stringContaining('indexing server research model')] })
    expect(confirm).not.toHaveBeenCalled()
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 301_000)
    try { expect(verifyChatReader(service.auth, alice.delegate!)).toBeUndefined() } finally { clock.mockRestore() }
    expect((await call(root, 'POST', '/auth/logout', { cookie: alice.cookie })).status).toBe(200)
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1))
    await expect(bases('alice')).rejects.toThrow()
    await expect(client.watch('replay-reader', 'message', undefined, vi.fn(), alice.delegate)).rejects.toThrow()
  })
  it('uses a saved embedding key only for its configured provider and endpoint', async () => {
    const requests: Array<string | undefined> = []
    const origin = async () => {
      const server = createServer((req, res) => {
        requests.push(req.headers.authorization)
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ data: [{ embedding: [0, 1] }] }))
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('missing address')
      return `http://127.0.0.1:${address.port}/v1`
    }
    const [configured, other] = await Promise.all([origin(), origin()])
    const service = await mountService({ embeddingProvider: 'openai', embeddingModel: 'fixture',
      embeddingBaseUrl: configured, embeddingApiKey: 'fixture-saved' })
    await service.probeEmbeddingDimensions()
    await service.probeEmbeddingDimensions({ baseUrl: other })
    await service.probeEmbeddingDimensions({ baseUrl: other, apiKey: 'fixture-explicit' })
    const { id: baseId } = await service.createBase({ name: 'probe', config: {
      embeddingProvider: 'openai', embeddingBaseUrl: other, embeddingApiKey: 'fixture-base', embeddingModel: 'base-model',
    } })
    await service.probeEmbeddingDimensions({ baseId, model: 'next' })
    await service.probeEmbeddingDimensions({ baseId, baseUrl: configured })
    await service.probeEmbeddingDimensions({ baseId, apiKey: '' })
    await service.probeEmbeddingDimensions({ baseId, baseUrl: configured + '/', inheritApiKey: true })
    await service.probeEmbeddingDimensions({ baseId, baseUrl: other, inheritApiKey: true })
    await service.probeEmbeddingDimensions({ baseId, baseUrl: '' })
    const empty = await service.createBase({ name: 'inherited', config: { embeddingProvider: 'none' } })
    await service.probeEmbeddingDimensions({ baseId: empty.id, provider: 'openai' })
    await expect(service.probeEmbeddingDimensions({ baseUrl: '' })).rejects.toThrow(/base URL/)
    await expect(service.setConfig({ embeddingBaseUrl: ' ' })).rejects.toThrow(/base URL/)
    expect(requests).toEqual(['Bearer fixture-saved', undefined, 'Bearer fixture-explicit', 'Bearer fixture-base', undefined, undefined, 'Bearer fixture-saved', undefined, undefined, 'Bearer fixture-saved'])
  })

  it('attributes research to the signed-in submitter and restricts the ledger to settings administrators', async () => {
    const { root, service } = await adFixture()
    const cookie = await login(root, 'alice', 'alice-pw')
    const admin = await login(root, 'bob', 'bob-pw')
    const session = 'sample-session'
    const rpcId = 'sample-request'
    const body = { session, page: 'sample-tab', action: 'submit', sequence: 1, rpcId, userId: 'bob' }
    expect((await call(root, 'POST', '/chat-view', { body })).status).toBe(401)
    expect((await call(root, 'POST', '/chat-view', { body, cookie })).status).toBe(200)
    service.chatPresence.begin(session, 'message', rpcId, () => {})
    const run = service.chatPresence.research(session)!
    service.recordCompletedResearch(run.runId, run.userId())
    service.recordCompletedResearch(run.runId, run.userId())
    service.chatPresence.end(session)
    expect((await call(root, 'GET', '/usage', { cookie })).status).toBe(403)
    const history = '/usage/research?userId=alice'
    expect((await call(root, 'GET', history, { cookie })).status).toBe(403)
    expect((await call(root, 'GET', history + '&before=invalid', { cookie: admin })).status).toBe(400)
    expect((await call(root, 'GET', history, { cookie: admin })).body.value).toEqual({ items: [] })
    const usage = await call(root, 'GET', '/usage', { cookie: admin })
    expect(usage.body.value).toMatchObject({ research: { completed: 1, uniqueUsers: 1, unattributed: 0,
      users: [{ userId: 'alice', runs: 1 }] } })
  })

  it('keeps non-policy directory groups for SharePoint checks', async () => {
    const { root } = await adFixture()
    const res = await call(root, 'POST', '/auth/login', { body: { username: 'alice', password: 'alice-pw' } })
    expect(res.status).toBe(200)
    const user = (res.body.value as { user: { groups: string[]; permissions: string[] } }).user
    expect(user.groups).toContain('Engineering')
    expect(user.permissions).toEqual(['read'])
  }, 30_000)

  it('rejects a Recall page reference after a new processing revision replaces the same document', async () => {
    const { root, service, pubId } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    const store = (service as unknown as { store: Store }).store
    const prior = store.getDocument(pubId)!
    const replace = async (revision: string) => store.putDocument({ ...prior, processing: {
      revision, artifactId: 'artifact', sourceHash: prior.sourceHash!, provider: 'builtin',
      optionsFingerprint: 'options', parsedAt: 1, completeness: 'complete', warnings: [],
    } })
    const part = (route: string) => fetch(`${root}/documents/${pubId}/${route}?processingRevision=rev-one`, { headers: { cookie } })
    await replace('rev-one')
    const original = await part('raw')
    expect(original.status).toBe(200)
    await original.arrayBuffer()
    await replace('rev-two')
    for (const route of ['raw', 'citation-view', 'text-window']) {
      const stale = await part(route)
      expect(stale.status).toBe(409)
      expect(await stale.json()).toMatchObject({ error: { code: 'conflict', reason: 'superseded_citation', message: expect.stringContaining('Search again') } })
    }
  })

  it('rejects invalid document and directory titles without changing the publication', async () => {
    const { root, service, pubId, engineeringBaseId } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    const prior = service.getDocumentHeader(pubId)
    const count = service.listDocuments(engineeringBaseId).length
    for (const title of [undefined, null, 42, '   ']) {
      const body = { title }
      expect((await call(root, 'PATCH', '/documents/' + pubId, { cookie, body })).status).toBe(400)
      expect((await call(root, 'POST', '/bases/' + engineeringBaseId + '/directories', { cookie, body })).status).toBe(400)
    }
    expect(service.getDocumentHeader(pubId)).toEqual(prior)
    expect(service.listDocuments(engineeringBaseId)).toHaveLength(count)
  })

  it('rejects stale publication reads for a renamed document across the panel routes', async () => {
    const { root, service, pubId, engineeringBaseId } = await adFixture()
    const cookie = await login(root, 'alice', 'alice-pw')
    const list = await call(root, 'GET', `/bases/${engineeringBaseId}/documents`, { cookie })
    const rows = list.body.value as Array<{ id: string; publication: string }>
    const revision = rows.find(doc => doc.id === pubId)!.publication
    const fetchPart = (part: string) => call(root, 'GET', `/documents/${pubId}${part}?publication=${revision}`, { cookie })
    expect((await fetchPart('/chunks')).status).toBe(200)
    const prior = service.getDocumentHeader(pubId)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(prior.updatedAt ?? prior.createdAt)
    try {
      const first = await service.reindexDocument(pubId, { mode: 'rechunk' })
      const second = await service.reindexDocument(pubId, { mode: 'rechunk' })
      expect(first.updatedAt).toBeGreaterThan(prior.updatedAt ?? prior.createdAt)
      expect(second.updatedAt).toBeGreaterThan(first.updatedAt!)
    } finally { clock.mockRestore() }
    expect((await fetchPart('/chunks')).status).toBe(409)
    const stale = await fetch(`${root}/documents/${pubId}/raw?publication=${revision}`, { headers: { cookie, accept: 'text/html' } })
    expect(stale.status).toBe(409)
    expect(await stale.text()).toContain('Reload the citation')
    const operationId = 'rename-document-receipt'
    const renamed = await call(root, 'PATCH', '/documents/' + pubId, { cookie: await login(root, 'bob', 'bob-pw'), body: { operationId, title: 'new name' } })
    expect(renamed.status).toBe(200)
    const receipt = await call(root, 'GET', '/operations/' + operationId, { cookie: await login(root, 'bob', 'bob-pw') })
    expect(receipt.body.value).toEqual({ state: 'completed', result: { id: pubId, title: 'new name', chunkCount: prior.chunkCount } })
    for (const part of ['', '/chunks', '/raw']) expect((await fetchPart(part)).status, part).toBe(409)
  })

  it('defaults document responses to metadata and a bounded text prefix', async () => {
    const { root, service, pubId } = await adFixture()
    const alice = await login(root, 'alice', 'alice-pw')
    const lean = await call(root, 'GET', `/documents/${pubId}`, { cookie: alice })
    expect(lean.status).toBe(200)
    const body = lean.body.value as { chunks?: unknown; rawText?: string }
    expect(body.chunks).toBeUndefined()
    expect((body.rawText ?? '').length).toBeLessThan(2_000_000)
    const full = await call(root, 'GET', `/documents/${pubId}?includeChunks=true`, { cookie: alice })
    expect(full.status).toBe(200)
    expect(Array.isArray((full.body.value as { chunks?: unknown }).chunks)).toBe(true)
    const store = (service as unknown as { store: Store }).store
    const preview = service.listChunks(pubId, 1)[0]!
    const point = vi.spyOn(store, 'getChunk')
    const response = await call(root, 'GET', `/documents/${pubId}/chunks?chunkId=${preview.id}`, { cookie: alice })
    expect(response.status).toBe(200)
    expect(point).toHaveBeenCalledWith(preview.id, false)
    expect((response.body.value as object[])[0]).not.toHaveProperty('embedding')
    service.listChunks(pubId, 1, 0, preview.id, true)
    expect(point).toHaveBeenCalledWith(preview.id, true)
    for (const [suffix, status] of [['?limit=500', 200], ['?limit=501', 400], ['?includeEmbeddings=true&limit=129', 400], ['?offset=0&limit=1', 200]]) {
      const page = await call(root, 'GET', `/documents/${pubId}/chunks${suffix}`, { cookie: alice })
      expect(page.status).toBe(status)
      if (status === 200) for (const item of page.body.value as object[]) expect(item).not.toHaveProperty('embedding')
    }
  }, 30_000)

  it('requires sync for the pipeline repair action when a damaged live file needs it', async () => {
    const { root, service, engineeringBaseId, pubId } = await adFixture()
    const { store } = service as unknown as { store: Store }
    await store.putDocument({ ...store.getDocument(pubId)!, incomplete: true })
    for (const account of ['editor', 'bob']) {
      const cookie = await login(root, account, account + '-pw')
      const res = await call(root, 'GET', '/pipeline?baseId=' + engineeringBaseId, { cookie })
      expect(res.body.value).toMatchObject({ embedding: { repairable: 1, canRepair: account === 'bob' } })
    }
  })

  it('filters pipeline counts and source paths through document access', async () => {
    const { root, service, engineeringBaseId } = await adFixture()
    const alice = await login(root, 'alice', 'alice-pw')
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const full = vi.spyOn(store, 'listDocuments')
    const res = await call(root, 'GET', `/pipeline?baseId=${encodeURIComponent(engineeringBaseId)}`, { cookie: alice })
    expect(res.status).toBe(200)
    expect(full).not.toHaveBeenCalled()
    full.mockRestore()
    const serialized = JSON.stringify(res.body.value)
    // Alice can read Engineering/pub.md but not the sibling secret.md.
    expect(serialized).not.toContain('/srv/')
    const embedding = (res.body.value as { embedding: { documents: number } }).embedding
    expect(embedding.documents).toBeGreaterThan(0)
    expect(embedding.documents).toBeLessThan(4)
  }, 30_000)

  it('rechecks pipeline permissions and row identities when the directory check completes', async () => {
    const { root, service, engineeringBaseId, pubId } = await adFixture()
    const alice = await login(root, 'alice', 'alice-pw')
    const internal = service as unknown as { store: import('../src/knowledge/store.js').Store; access: import('../src/knowledge/acl.js').AccessController }
    const { store, access } = internal
    const allowed = access.allowedRows.bind(access)
    const url = '/pipeline?baseId=' + encodeURIComponent(engineeringBaseId)
    const baseline = await call(root, 'GET', url, { cookie: alice })
    const docs = (baseline.body.value as { embedding: { documents: number } }).embedding.documents
    vi.spyOn(access, 'allowedRows').mockImplementationOnce(async (...args) => {
      const grants = await allowed(...args)
      await store.putDocument({ ...store.getDocument(pubId)!, sourcePath: '/srv/kb/secret.md' })
      return grants
    })
    const changed = await call(root, 'GET', url, { cookie: alice })
    expect(changed.status).toBe(200)
    expect(changed.body.value).toMatchObject({ embedding: { documents: docs - 1 } })
    vi.spyOn(access, 'allowedRows').mockImplementationOnce(async (...args) => {
      const grants = await allowed(...args)
      const base = store.getBase(engineeringBaseId)!
      await store.putBase({ ...base, config: { ...base.config, ownerId: 'other-owner' } })
      return grants
    })
    expect((await call(root, 'GET', url, { cookie: alice })).status).toBe(404)
  }, 30_000)

  it('filters bases, documents, search hits and raw citations per user', async () => {
    const { root, engineeringBaseId, pubId, secretId, noteId } = await adFixture()

    const status = await call(root, 'GET', '/auth/status')
    expect(status.body.value).toMatchObject({ mode: 'ad', signedIn: false, canConfigure: false })

    expect((await call(root, 'POST', '/search', { body: { query: 'needle' } })).status).toBe(401)
    const bad = await call(root, 'POST', '/auth/login', { body: { username: 'alice', password: 'wrong' } })
    expect(bad.status).toBe(401)

    const alice = await login(root, 'alice', 'alice-pw')
    const aliceStatus = await call(root, 'GET', '/auth/status', { cookie: alice })
    expect(aliceStatus.body.value).toMatchObject({
      mode: 'ad', signedIn: true, canConfigure: false,
      user: { id: 'alice', kind: 'ad', permissions: ['read'] },
    })
    expect(JSON.stringify(aliceStatus.body)).not.toContain('mock:alice')

    const bases = await call(root, 'GET', '/bases', { cookie: alice })
    expect(bases.status).toBe(200)
    expect((bases.body.value as Array<{ id: string }>).map(base => base.id)).toEqual([engineeringBaseId])

    const docs = await call(root, 'GET', `/bases/${engineeringBaseId}/documents`, { cookie: alice })
    expect(docs.status).toBe(200)
    expect((docs.body.value as Array<{ id: string }>).map(document => document.id).sort()).toEqual([noteId, pubId].sort())
    expect(JSON.stringify(docs.body)).not.toContain(secretId)

    const search = await call(root, 'POST', '/search', { cookie: alice, body: { query: 'needle', topK: 10 } })
    expect(search.status, JSON.stringify(search.body)).toBe(200)
    const value = search.body.value as { hits: Array<{ docId: string }>; acl?: { mode: string; hidden: number } }
    expect(new Set(value.hits.map(hit => hit.docId))).toEqual(new Set([pubId, noteId]))
    expect(value.acl).toMatchObject({ mode: 'prefilter' })

    expect((await call(root, 'GET', `/documents/${secretId}`, { cookie: alice })).status).toBe(404)
    expect((await call(root, 'GET', `/documents/${secretId}/raw`, { cookie: alice })).status).toBe(404)
    expect((await call(root, 'GET', `/documents/${secretId}/text-window`, { cookie: alice })).status).toBe(404)
    const excerpt = await call(root, 'GET', `/documents/${pubId}/text-window`, { cookie: alice })
    expect(excerpt.body.value).toMatchObject({ text: 'needle public alpha', start: 0, line: 1 })
    expect((await call(root, 'GET', `/documents/${pubId}/text-window?after=1&revision=old`, { cookie: alice })).status).toBe(409)
    expect((await call(root, 'GET', `/documents/${pubId}/text-window?before=2&after=1`, { cookie: alice })).status).toBe(400)
    const pubRaw = await fetch(`${root}/documents/${pubId}/raw`, { headers: { cookie: alice } })
    expect(pubRaw.status).toBe(200)
    expect(Buffer.from(await pubRaw.arrayBuffer()).toString('utf8')).toBe('needle public alpha')
    expect((await call(root, 'GET', `/documents/${noteId}`, { cookie: alice })).status).toBe(200)

    // Readers may create a private base for themselves, but cannot administer
    // existing bases or read the raw policy file.
    const privateBase = await call(root, 'POST', '/bases', { cookie: alice, body: { name: 'reader-private' } })
    expect(privateBase.status).toBe(200)
    const privateBaseId = (privateBase.body.value as { id: string }).id
    const upload = await call(root, 'POST', `/bases/${privateBaseId}/files-batch`, {
      cookie: alice,
      body: { operationId: 'reader-upload-12345', files: [{ fileName: 'mine.md', contentBase64: Buffer.from('# mine\n').toString('base64') }] },
    })
    expect(upload.status, JSON.stringify(upload.body)).toBe(200)
    const carol = await login(root, 'carol', 'carol-pw')
    const receipt = (cookie: string) => call(root, 'GET', '/operations/reader-upload-12345', { cookie })
    expect((await receipt(alice)).body.value).toEqual({ state: 'completed', result: upload.body.value })
    expect((await receipt(carol)).body.value).toEqual({ state: 'unknown' })
    const intruder = await call(root, 'POST', `/bases/${privateBaseId}/files-batch`, {
      cookie: carol,
      body: { files: [{ fileName: 'theirs.md', contentBase64: Buffer.from('# theirs\n').toString('base64') }] },
    })
    expect(intruder.status).toBe(403)
    // A reader may manage only their own private base; another base answers 404
    // so the route does not confirm that it exists.
    expect((await call(root, 'PATCH', `/bases/${engineeringBaseId}`, { cookie: alice, body: { config: { shared: true } } })).status).toBe(404)
    expect((await call(root, 'GET', '/auth/policy', { cookie: alice })).status).toBe(403)

    // Provider credentials are redacted for readers.
    const readerConfig = await call(root, 'GET', '/config', { cookie: alice })
    expect(readerConfig.status).toBe(200)
    expect(readerConfig.body.value).toMatchObject({ embeddingApiKey: '', rerankApiKey: '' })

    const bob = await login(root, 'bob', 'bob-pw')
    expect((await call(root, 'GET', '/auth/policy', { cookie: bob })).status).toBe(200)

    // Admin-created bases are catalog entries, not private to the admin.
    const adminBase = await call(root, 'POST', '/bases', { cookie: bob, body: { name: 'admin-catalog' } })
    expect(adminBase.status).toBe(200)
    const adminBaseId = (adminBase.body.value as { id: string }).id
    const aliceBases = await call(root, 'GET', '/bases', { cookie: alice })
    expect((aliceBases.body.value as Array<{ id: string }>).map(base => base.id)).toContain(adminBaseId)
    expect((await call(root, 'GET', '/config', { cookie: bob })).status).toBe(200)

    // Admin marks the base shared: alice now sees the previously hidden file.
    const patch = await call(root, 'PATCH', `/bases/${engineeringBaseId}`, { cookie: bob, body: { config: { shared: true } } })
    expect(patch.status, JSON.stringify(patch.body)).toBe(200)
    const sharedDocs = await call(root, 'GET', `/bases/${engineeringBaseId}/documents`, { cookie: alice })
    expect((sharedDocs.body.value as Array<{ id: string }>).map(document => document.id).sort())
      .toEqual([noteId, pubId, secretId].sort())
    const sharedRaw = await fetch(`${root}/documents/${secretId}/raw`, { headers: { cookie: alice } })
    expect(sharedRaw.status).toBe(200)

    await call(root, 'POST', '/auth/logout', { cookie: alice, body: {} })
    expect((await call(root, 'POST', '/search', { cookie: alice, body: { query: 'needle' } })).status).toBe(401)
    expect((await call(root, 'GET', '/auth/status', { cookie: alice })).body.value).toMatchObject({ signedIn: false })
  }, 30_000)

  it('executes the IT runbook sign-in, base listing, search and logout example against the API', async () => {
    const { root, service } = await adFixture()
    const { promisify } = await import('node:util')
    const { execFile } = await import('node:child_process')
    const run = promisify(execFile)
    const source = await (await import('node:fs/promises')).readFile(new URL('../docs/it-runbook.md', import.meta.url), 'utf8')
    const example = /```python\r?\n([\s\S]*?)\r?\n```/.exec(source)?.[1]
    expect(example).toBeTruthy()
    const fixture = "import builtins,getpass; builtins.input=lambda *a:'alice'; getpass.getpass=lambda *a:'alice-pw'\n"
    // AD support requires Python on the host. The core suite also runs on
    // Windows installations without AD or Python.
    const commands = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3']
    for (const name of commands) {
      try {
        const { stdout } = await run(name, ['-c', fixture + example], { env: { ...process.env, KB_ORIGIN: new URL(root).origin, NO_PROXY: '127.0.0.1' }, timeout: 15_000 })
        expect(stdout).toMatch(/(lexical|hybrid|vector)/)
        expect(service.auth.activeUser('alice')).toBeUndefined()
        return
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    if (process.platform !== 'win32') throw new Error('Python 3 is required for the AD runbook verification')
  })
  it('ends owner-only editing when an administrator publishes a private base', async () => {
    const { service, root } = await adFixture()
    const cookie = await login(root, 'alice', 'alice-pw')
    const privateBase = await service.createBase({ name: 'submitted', config: { ownerId: 'alice' } })
    await service.renameBase(privateBase.id, { config: { shared: true } })
    const path = '/bases/' + privateBase.id
    expect((await call(root, 'PATCH', path, { cookie, body: { name: 'change' } })).status).toBe(404)
    expect((await call(root, 'POST', path + '/files-batch', { cookie, body: { files: [] } })).status).toBe(403)
    expect((await call(root, 'DELETE', path, { cookie })).status).toBe(404)
    expect(service.listBases().find(base => base.id === privateBase.id)?.name).toBe('submitted')
  })

  it('preserves the original file when its owner loses editing rights during replacement', async () => {
    const { service, root } = await adFixture()
    const cookie = await login(root, 'alice', 'alice-pw'), user = service.auth.userForToken(tokenFromCookie(cookie)!)!
    const base = await service.createBase({ name: 'draft', config: { ownerId: 'alice' } })
    const req = (text: string) => ({ baseId: base.id, fileName: 'memo.md', contentBase64: Buffer.from(text).toString('base64') })
    const original = await service.addFileDocument(req('Original approved memo'))
    const internals = service as unknown as { store: import('../src/knowledge/store.js').Store; extractDocumentText: (input: unknown) => Promise<unknown> }
    await vi.waitFor(() => expect(internals.store.getDocument(original.id)?.chunkCount).toBe(1))
    let entered!: () => void, finish!: () => void
    const running = new Promise<void>(done => { entered = done }), gate = new Promise<void>(done => { finish = done })
    const parse = internals.extractDocumentText.bind(service)
    vi.spyOn(internals, 'extractDocumentText').mockImplementationOnce(async input => { entered(); await gate; return parse(input) })
    const pending = service.addFileDocument({ ...req('Updated private memo'), title: 'Unpublished title', conflict: 'replace' }, undefined, user)
    const rejected = expect(pending).rejects.toMatchObject({ status: 403 })
    await running
    const pipeline = () => call(root, 'GET', '/pipeline?baseId=' + base.id, { cookie })
    let during
    try {
      during = await pipeline()
      await service.renameBase(base.id, { config: { shared: true } })
    } finally { finish() }
    await rejected
    expect(during.body.value).toMatchObject({ active: [{ documentId: original.id, title: original.title, stage: 'parsing' }] })
    expect(JSON.stringify(during.body)).not.toContain('Unpublished title')
    expect((await pipeline()).body.value).toMatchObject({ active: [] })
    expect(internals.store.listDocuments(base.id).map(doc => [doc.id, doc.rawText])).toEqual([[original.id, 'Original approved memo']])
  })

  it('lists bases with a cleared or legacy null SMB binding', async () => {
    const { service, root, engineeringBaseId: id } = await adFixture()
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const cookie = await login(root, 'alice', 'alice-pw')
    await service.renameBase(id, { config: { smb: null } as never })
    expect(store.getBase(id)?.config).not.toHaveProperty('smb')
    for (const legacy of [false, true]) {
      if (legacy) { const b = store.getBase(id)!; await store.putBase({ ...b, config: { ...b.config, smb: null } as never }) }
      const list = await call(root, 'GET', '/bases', { cookie })
      expect(list.status).toBe(200)
      expect((list.body.value as Array<{ id: string }>).some(row => row.id === id)).toBe(true)
    }
  })

  it('counts visible children and hides live scan paths and signed URLs from readers', async () => {
    const { root, service, engineeringBaseId: baseId, secretId, noteId } = await adFixture()
    const directory = await service.createDirectory(baseId, 'Public')
    const data = service as unknown as { store: import('../src/knowledge/store.js').Store }
    for (const id of [secretId, noteId]) {
      const doc = data.store.getDocument(id)!
      await data.store.putDocument({ ...doc, parentDirectoryId: directory.id,
        ...(id === noteId ? { url: 'https://example.org/guide?token=hidden#secret' } : {}) })
    }
    const active = { sourceId: directory.id, runId: 'one', title: 'Public', processed: 2, lastPath: 'private-file.md' }
    vi.spyOn(service, 'getDirectoryRescan').mockReturnValue({ active })
    const cookie = await login(root, 'alice', 'alice-pw')
    const docs = await call(root, 'GET', `/bases/${baseId}/documents`, { cookie })
    const rows = docs.body.value as Array<{ id: string; childCount?: number; url?: string }>
    expect(rows.find(row => row.id === directory.id)?.childCount).toBe(1)
    expect(rows.find(row => row.id === noteId)?.url).toBe('https://example.org/guide')
    const scan = await call(root, 'GET', `/documents/${directory.id}/rescan`, { cookie })
    expect(scan.status).toBe(200)
    expect(JSON.stringify(scan.body)).not.toContain(active.lastPath)
    expect(scan.body.value).toMatchObject({ active: { processed: 0, countsRedacted: true } })
    const impact = await call(root, 'GET', `/documents/${directory.id}/delete-impact`, { cookie })
    expect(impact.body.value).toMatchObject({ files: 0, directories: 0, chunks: 0, rawSnapshots: 0 })
    expect(impact.body.value).not.toHaveProperty('revision')
    const stats = await call(root, 'GET', `/bases/${baseId}/stats`, { cookie })
    expect(stats.body.value).toMatchObject({ embedded: false })
    const detail = await call(root, 'GET', `/documents/${noteId}`, { cookie })
    expect(JSON.stringify(detail.body)).not.toContain('token=hidden')
  })

  it('redacts absolute source paths from readers while administrators keep them', async () => {
    const { root, engineeringBaseId, pubId } = await adFixture()
    const alice = await login(root, 'alice', 'alice-pw')
    const documents = await call(root, 'GET', `/bases/${engineeringBaseId}/documents`, { cookie: alice })
    expect(documents.status).toBe(200)
    const listed = documents.body.value as Array<{ id: string; sourcePath?: string }>
    expect(listed.map(document => document.id)).toContain(pubId)
    expect(listed.every(document => document.sourcePath === undefined)).toBe(true)
    expect(JSON.stringify(documents.body)).not.toContain('/srv/')
    const detail = await call(root, 'GET', `/documents/${pubId}`, { cookie: alice })
    expect(detail.status).toBe(200)
    expect((detail.body.value as { sourcePath?: string }).sourcePath).toBeUndefined()
    // Base summaries carry source lines too; a reader must not receive the
    // absolute path even when the base is fully visible to them.
    const bases = await call(root, 'GET', '/bases', { cookie: alice })
    expect(JSON.stringify(bases.body)).not.toContain('/srv/')

    const bob = await login(root, 'bob', 'bob-pw')
    const adminDetail = await call(root, 'GET', `/documents/${pubId}`, { cookie: bob })
    expect(adminDetail.status).toBe(200)
    expect((adminDetail.body.value as { sourcePath?: string }).sourcePath).toBe('/srv/kb/pub.md')
  }, 30_000)

  it('hides the importing account from readers while administrators keep it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-attribution-redaction-'))
    const { service, root, engineeringBaseId } = await adFixture(dir)
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await writeFile(join(dir, 'note.md'), '# note\n\nattribution body')
    const dave = await login(root, 'dave', 'dave-pw')
    const started = await call(root, 'POST', `/bases/${engineeringBaseId}/import-directory`, {
      cookie: dave,
      body: { path: dir },
    })
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    const jobId = (started.body.value as { jobId: string }).jobId
    await service.waitForIdle(30_000)

    // A reader who can see the base can read its progress, but not which
    // account owns the job or the live quota reservation behind it.
    const alice = await login(root, 'alice', 'alice-pw')
    const readerStatus = await call(root, 'GET', `/import-directory/${jobId}`, { cookie: alice })
    expect(readerStatus.status).toBe(200)
    const readerJob = readerStatus.body.value as { importedBy?: string; quota?: unknown; current?: string }
    expect(readerJob.importedBy).toBeUndefined()
    expect(readerJob.quota).toBeUndefined()
    expect(readerJob.current).toBe('')

    // A settings administrator still receives the attribution field.
    const bob = await login(root, 'bob', 'bob-pw')
    const adminStatus = await call(root, 'GET', `/import-directory/${jobId}`, { cookie: bob })
    expect(adminStatus.status).toBe(200)
    expect((adminStatus.body.value as { importedBy?: string }).importedBy).toBe('dave')
  }, 30_000)

  it('rejects sync imports outside an approved mount, through symlinks or into a private copy', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-mount-policy-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const mount = join(dir, 'approved')
    await mkdir(mount)
    const secret = join(dir, 'secret.md')
    await writeFile(secret, 'private host bytes')
    await symlink(secret, join(mount, 'alias.md'))
    const { root, service, engineeringBaseId } = await adFixture(mount)
    const dave = await login(root, 'dave', 'dave-pw')
    const privateBase = await service.createBase({ name: 'Copy', config: { shared: false, ownerId: 'dave' } })
    const read = vi.spyOn(service, 'estimatePathImport')
    for (const [id, path] of [[privateBase.id, secret], [engineeringBaseId, secret], [engineeringBaseId, join(mount, 'alias.md')]]) {
      for (const operation of ['import-directory', 'import-directory-tree', 'import-path']) {
        const result = await call(root, 'POST', `/bases/${id}/${operation}`, { cookie: dave, body: { path } })
        expect(result.status).toBe(403)
      }
    }
    expect(read).not.toHaveBeenCalled()
    expect(service.listDocuments(privateBase.id)).toHaveLength(0)
    expect(service.importJobs()).toHaveLength(0)
  })

  it('rejects same-site mutations and rechecks sessions after a slow upload', async () => {
    const { root, service } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    const url = new URL(root + '/processing/pause')
    for (const headers of [new Headers({ cookie }), new Headers({ cookie, origin: 'http://127.0.0.1:1', 'x-dsh-knowledge-management': '1' })]) {
      expect((await fetch(url, { method: 'POST', headers })).status).toBe(403)
    }
    let authenticated!: () => void
    const ready = new Promise<void>(resolve => { authenticated = resolve })
    const original = service.auth.authenticate.bind(service.auth)
    vi.spyOn(service.auth, 'authenticate').mockImplementationOnce(request => {
      const user = original(request)
      authenticated()
      return user
    })
    const response = new Promise<number>((resolve, reject) => {
      const held = httpRequest(url, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' } },
        res => { res.resume(); resolve(res.statusCode!) })
      held.on('error', reject)
      held.write('{')
      void ready.then(() => service.logout(tokenFromCookie(cookie))).then(() => held.end('}'), reject)
    })
    expect(await response).toBe(401)
  })

  it.each(['bulk', 'restore'])('keeps a tracked %s running across HTTP disconnect and reports the result once', async kind => {
    const { root, service, engineeringBaseId, pubId } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    const operationId = 'tracked-rebuild-12345'
    const read = async () => (await call(root, 'GET', '/operations/' + operationId, { cookie })).body.value
    const abort = new AbortController()
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const restore = service.restoreBase.bind(service)
    const bulk = service.reindexDocuments.bind(service)
    const start = kind === 'restore'
      ? vi.spyOn(service, 'restoreBase').mockImplementation(async (...args) => { await held; return restore(...args) })
      : vi.spyOn(service, 'reindexDocuments').mockImplementation(async (...args) => { await held; return bulk(...args) })
    const path = kind === 'restore' ? '/bases/' + engineeringBaseId + '/restore' : '/documents/reindex'
    const response = fetch(root + path, { method: 'POST', signal: abort.signal,
      headers: { cookie, 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' },
      body: JSON.stringify({ operationId, ...(kind === 'restore' ? { name: 'recovered copy' } : { ids: [pubId] }) }),
    }).catch(error => error)
    try {
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
      abort.abort()
      expect((await response).name).toBe('AbortError')
      expect(await read()).toEqual({ state: 'running' })
    } finally { release() }
    await vi.waitFor(async () => expect(await read()).toEqual({ state: 'completed', result: kind === 'restore'
      ? { id: expect.any(String), name: 'recovered copy' } : { reindexed: 1, skipped: 0, failed: 0, items: [] } }), { timeout: 5000 })
    expect(start).toHaveBeenCalledOnce()
  })

  it.each(['session', 'source grant'])('cancels a long restore after its %s is revoked and keeps the destination unpublished', async reason => {
    const { root, service, engineeringBaseId } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const read = store.raw!.read.bind(store.raw)
    const send = vi.spyOn(service as unknown as { embedTextsOnce: (...args: unknown[]) => Promise<number[][]> }, 'embedTextsOnce')
    const readOnce = vi.spyOn(store.raw!, 'read').mockImplementationOnce(async (...args) => {
      const bytes = await read(...args)
      if (reason === 'session') await service.logout(tokenFromCookie(cookie))
      else vi.spyOn(service.auth.backend!, 'checkAccess').mockImplementation(async (_ticket, probes) => probes.map(() => false))
      return bytes
    })
    const result = await call(root, 'POST', '/bases/' + engineeringBaseId + '/restore', { cookie, body: { name: 'unpublished restore', operationId: 'tracked-restore-1234' } })
    expect(readOnce).toHaveBeenCalled()
    expect(result.status).toBe(reason === 'session' ? 401 : 403)
    expect(send).not.toHaveBeenCalled()
    expect(store.listBases().some(base => base.name === 'unpublished restore')).toBe(false)
  })

  it('withholds an in-flight download when its original session ends', async () => {
    const { root, service, pubId } = await adFixture()
    const cookie = await login(root, 'alice', 'alice-pw')
    const raw = service.getRawFile.bind(service)
    vi.spyOn(service, 'getRawFile').mockImplementationOnce(async id => {
      const result = await raw(id)
      await service.logout(tokenFromCookie(cookie))
      return result
    })
    const response = await fetch(root + '/documents/' + pubId + '/raw', { headers: { cookie } })
    expect(response.status).toBe(401)
    expect(await response.text()).not.toContain('needle public alpha')
  })

  it('withholds a download after the base policy changes during its storage read', async () => {
    const { root, service, pubId, engineeringBaseId } = await adFixture()
    const cookie = await login(root, 'alice', 'alice-pw')
    const raw = service.getRawFile.bind(service)
    vi.spyOn(service, 'getRawFile').mockImplementationOnce(async id => {
      const result = await raw(id)
      await service.renameBase(engineeringBaseId, { config: { smb: { server: 'dc1.kb.example', share: 'Data', prefix: 'HR', localRoot: '/srv/hr' } } })
      return result
    })
    const response = await fetch(root + '/documents/' + pubId + '/raw', { headers: { cookie } })
    expect(response.status).toBe(404)
    expect(await response.text()).not.toContain('needle public alpha')
  })

  it('limits service-account directory schedules to settings administrators', async () => {
    const pathRoot = await mkdtemp(join(tmpdir(), 'kb-scheduled-root-'))
    cleanups.push(() => rm(pathRoot, { recursive: true, force: true }))
    const { root, service, engineeringBaseId } = await adFixture(pathRoot)
    const directory = await service.createDirectory(engineeringBaseId, 'Engineering', undefined, 'limited', undefined, pathRoot)
    const path = `/documents/${directory.id}/sync-settings`
    const update = async (user: string) => call(root, 'PUT', path, { cookie: await login(root, user, user + '-pw'), body: { intervalMinutes: 60 } })
    expect((await update('limited')).status).toBe(403)
    expect(service.getDocument(directory.id).syncIntervalMinutes).toBeUndefined()
    expect((await update('bob')).status).toBe(200)
    expect(service.getDocument(directory.id).syncIntervalMinutes).toBe(60)
    await service.setDirectorySyncInterval(directory.id, 0)
  })

  it('exposes a delegated import capability without disclosing SMB coordinates', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-delegated-path-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const { root, engineeringBaseId: id } = await adFixture(dir)
    const cookie = await login(root, 'operator', 'operator-pw')
    const bases = (await call(root, 'GET', '/bases', { cookie })).body.value as Array<{ id: string }>
    const summary = bases.find(base => base.id === id)
    expect(summary).toMatchObject({ canImportPath: true, canUploadFiles: false, canSyncDrive: false })
    expect(summary).not.toHaveProperty('config.smb')
    expect(JSON.stringify(summary)).not.toContain(dir)
  })

  it.each(['import-directory', 'import-directory-tree', 'import-path'])('filters denied descendants from %s before billing and reading', async operation => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-nested-rights-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await mkdir(join(dir, 'restricted'))
    await writeFile(join(dir, 'restricted', 'private.md'), 'secret content '.repeat(8000))
    await writeFile(join(dir, 'direct-denial.md'), 'another denial '.repeat(8000))
    await writeFile(join(dir, 'allowed.md'), 'a small piece of allowed content')
    const { root, service, engineeringBaseId: id } = await adFixture(dir)
    service.setUserControls('limited', { storageLimitBytes: 24_000 })
    const cookie = await login(root, 'limited', 'limited-pw')
    const operationId = operation === 'import-path' ? 'tracked-folder-12345' : undefined
    const reply = await call(root, 'POST', `/bases/${id}/${operation}`, { cookie, body: { path: dir, operationId } })
    expect(reply.status, JSON.stringify(reply.body)).toBe(200)
    if (operationId) {
      const receipt = await call(root, 'GET', '/operations/' + operationId, { cookie })
      expect(receipt.body.value).toMatchObject({ state: 'completed', result: {
        kind: 'directory', imported: 1, sync: { items: [] },
      } })
    }
    expect(JSON.stringify(reply.body)).not.toMatch(/restricted|private\.md|direct-denial/)
    if (operation === 'import-directory') expect(reply.body.value).toMatchObject({ total: 1 })
    await service.waitForIdle()
    const names = service.listDocuments(id).map(doc => doc.title)
    expect(names).toContain('allowed.md')
    expect(names).not.toContain('private.md')
    expect(names).not.toContain('direct-denial.md')
  })

  it.each([100_000, null])('honors a quota changed to %s during a path estimate', async storageLimitBytes => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-path-limit-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const { service, root, engineeringBaseId } = await adFixture(dir)
    await writeFile(join(dir, 'sample.md'), 'content')
    service.setUserControls('dave', { storageLimitBytes: 1 })
    const cookie = await login(root, 'dave', 'dave-pw')
    const estimate = service.estimatePathImport.bind(service)
    const spy = vi.spyOn(service, 'estimatePathImport').mockImplementationOnce(async (...args) => {
      const result = await estimate(...args)
      service.setUserControls('dave', { storageLimitBytes })
      return result
    })
    try {
      const response = await call(root, 'POST', `/bases/${engineeringBaseId}/import-directory`, { cookie, body: { path: dir } })
      expect(response.status, JSON.stringify(response.body)).toBe(200)
      await service.waitForIdle()
      expect(service.listDocuments(engineeringBaseId).some(doc => doc.title === 'sample.md')).toBe(true)
    } finally { spy.mockRestore() }
  })

  it('applies a sync operator storage quota to server-side path imports', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-quota-path-'))
    const { service, root, engineeringBaseId } = await adFixture(dir)
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await writeFile(join(dir, 'large.md'), `# large\n\n${'quota body '.repeat(600)}`)
    service.setUserControls('dave', { storageLimitBytes: 1024 })
    const dave = await login(root, 'dave', 'dave-pw')
    const response = await call(root, 'POST', `/bases/${engineeringBaseId}/import-directory`, {
      cookie: dave,
      body: { path: dir },
    })
    // The estimate (twice the raw bytes plus per-file overhead) exceeds the
    // ceiling before a job is registered; path imports must not bypass quota.
    expect(response.status).toBe(413)
    expect(response.body.error?.code).toBe('storage_quota_exceeded')
    expect(service.importJobs().some(job => job.baseId === engineeringBaseId)).toBe(false)
  }, 30_000)

  it('answers 413 when a compressed DOCX exceeds the limit at commit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-quota-compressed-'))
    const { service, root, engineeringBaseId } = await adFixture(dir)
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const text = 'Compressed evidence sentence with enough words to survive extraction. '.repeat(3000)
    const file = join(dir, 'compressed.docx')
    await writeFile(file, await makeCompressedDocx(text))
    service.setUserControls('dave', { storageLimitBytes: 100_000 })
    const dave = await login(root, 'dave', 'dave-pw')

    // The pre-check sees a few kilobytes and passes; the commit sees 210k
    // extracted characters plus vectors and must reject with 413.
    const response = await call(root, 'POST', `/bases/${engineeringBaseId}/import-path`, {
      cookie: dave,
      body: { path: file },
    })
    expect(response.status, JSON.stringify(response.body)).toBe(413)
    expect(response.body.error?.code).toBe('storage_quota_exceeded')
    expect(service.listDocuments(engineeringBaseId).some(document => document.title === 'compressed.docx')).toBe(false)
    expect((await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes ?? 0).toBe(0)
  }, 60_000)

  it('charges a path re-sync only for new files and attributes them to the importer', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-quota-cumulative-'))
    const { service, root, engineeringBaseId } = await adFixture(dir)
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await writeFile(join(dir, 'small.md'), `# small\n\n${'quota body '.repeat(20)}`)
    // Enough for the first file, the no-op resync and one small addition, but
    // not for a large new file. The old pre-check recharged the whole tree, so
    // an identical resync was rejected; only new/changed files may count.
    service.setUserControls('dave', { storageLimitBytes: 30_000 })
    const dave = await login(root, 'dave', 'dave-pw')
    const importPath = () => call(root, 'POST', `/bases/${engineeringBaseId}/import-path`, {
      cookie: dave,
      body: { path: dir },
    })
    const daveUsage = async () => {
      const usage = (await service.usageOverview()).users.find(user => user.userId === 'dave')
      return { bytes: usage?.storageBytes ?? 0, documents: usage?.documents ?? 0 }
    }

    const before = await service.usageOverview()
    const daveBefore = before.users.find(user => user.userId === 'dave')?.storageBytes ?? 0
    const publicBefore = before.users.find(user => user.userId === 'public')?.storageBytes ?? 0

    const first = await importPath()
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    const afterFirst = await daveUsage()
    expect(afterFirst.bytes).toBeGreaterThan(daveBefore)
    expect(afterFirst.documents).toBeGreaterThan(0)
    // Attribution moved off the unowned base's public row: the fixture's own
    // public documents are unchanged while Dave's row grew.
    expect((await service.usageOverview()).users.find(user => user.userId === 'public')?.storageBytes ?? 0).toBe(publicBefore)

    // An identical second import is a no-op: the estimate charges zero new
    // bytes, and the sync leaves the tree unchanged (200, not 413).
    const second = await importPath()
    expect(second.status, JSON.stringify(second.body)).toBe(200)
    expect(await daveUsage()).toEqual(afterFirst)

    // A genuinely new file that fits is charged normally.
    await writeFile(join(dir, 'new.md'), `# new\n\n${'fresh body '.repeat(20)}`)
    const third = await importPath()
    expect(third.status, JSON.stringify(third.body)).toBe(200)
    const afterThird = await daveUsage()
    expect(afterThird.bytes).toBeGreaterThan(afterFirst.bytes)
    expect(afterThird.documents).toBeGreaterThan(afterFirst.documents)

    // A large new file no longer fits; the fast pre-check still rejects it
    // without touching the stored documents.
    await writeFile(join(dir, 'large.md'), `# large\n\n${'quota body '.repeat(4_000)}`)
    const rejected = await importPath()
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(413)
    expect(rejected.body.error?.code).toBe('storage_quota_exceeded')
    expect(await daveUsage()).toEqual(afterThird)
  }, 30_000)

  it('never sends ACL-denied passages to the reranker', async () => {
    const { service, root, secretId } = await adFixture()
    const alice = await login(root, 'alice', 'alice-pw')
    const engine = (service as unknown as {
      searchEngine: { reranker: { apply: (...args: unknown[]) => Promise<unknown> } }
    }).searchEngine
    const original = engine.reranker.apply
    let seen: Array<{ docId: string; text: string; title?: string }> = []
    engine.reranker.apply = (async (...args: unknown[]) => {
      seen = args[3] as Array<{ docId: string; text: string; title?: string }>
      return { hits: seen, reranked: false }
    }) as never
    try {
      const search = await call(root, 'POST', '/search', { cookie: alice, body: { query: 'needle', topK: 10 } })
      expect(search.status).toBe(200)
    } finally {
      engine.reranker.apply = original
    }
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every(hit => hit.docId !== secretId)).toBe(true)
    expect(JSON.stringify(seen)).not.toContain('needle secret')
  }, 30_000)

  it('rechecks publication from headers after reranking a large readable document', async () => {
    const { service, root, engineeringBaseId, pubId } = await adFixture()
    const alice = await login(root, 'alice', 'alice-pw')
    const { store, searchEngine } = service as unknown as {
      store: Store; searchEngine: { reranker: { apply: (...args: unknown[]) => Promise<unknown> } }
    }
    const current = store.getDocument(pubId)!
    const large = { ...current, rawText: 'project records '.repeat(640_000) }
    await store.putDocument(large)
    const original = searchEngine.reranker.apply
    let sawPublished = false
    searchEngine.reranker.apply = (async (...args: unknown[]) => {
      const hits = args[3] as Array<{ docId: string }>
      sawPublished = hits.some(hit => hit.docId === pubId)
      await store.putDocument({ ...large, updatedAt: (large.updatedAt ?? large.createdAt) + 1 })
      return { hits, reranked: false }
    }) as never
    const fullReads = vi.spyOn(store, 'getDocument')
    try {
      const result = await call(root, 'POST', '/search', { cookie: alice, body: { baseId: engineeringBaseId, query: 'needle', topK: 10 } })
      expect(result.status).toBe(200)
      expect(sawPublished).toBe(true)
      expect((result.body.value as { hits: Array<{ docId: string }> }).hits.every(hit => hit.docId !== pubId)).toBe(true)
      expect(fullReads.mock.calls.filter(([id]) => id === pubId)).toHaveLength(0)
    } finally {
      fullReads.mockRestore()
      searchEngine.reranker.apply = original
    }
  }, 30_000)

  it('times base and document visibility without including retrieval in ACL elapsed time', async () => {
    const { root, service, engineeringBaseId, pubId } = await adFixture()
    const alice = await login(root, 'alice', 'alice-pw'), user = service.auth.userForToken(tokenFromCookie(alice)!)!
    const inner = service as unknown as {
      accessibleBases: (...args: unknown[]) => Promise<Set<string>>
      searchEngine: import('../src/knowledge/search.js').KnowledgeSearch
    }
    const visible = inner.accessibleBases.bind(service)
    const rank = inner.searchEngine.search.bind(inner.searchEngine)
    let now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    const probe = vi.spyOn(inner, 'accessibleBases').mockImplementation(async (...args) => {
      now += 50
      return visible(...args)
    })
    const retrieval = vi.spyOn(inner.searchEngine, 'search').mockImplementation(async (...args) => {
      now += 800
      return rank(...args)
    })
    try {
      const result = await service.searchAuthorized(user, { query: 'needle', mode: 'lexical', baseId: engineeringBaseId, filter: { docIds: [pubId] } })
      expect(result.acl).toMatchObject({ elapsedMs: 50, checked: 1 })
      expect(retrieval).toHaveBeenCalledOnce()
    } finally { clock.mockRestore(); probe.mockRestore(); retrieval.mockRestore() }
  })

  it('limits a document-scoped search to its named rows before SMB authorization and ranking', async () => {
    const { root, service, engineeringBaseId, pubId, secretId } = await adFixture()
    const alice = await login(root, 'alice', 'alice-pw'), user = service.auth.userForToken(tokenFromCookie(alice)!)!
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const enumerate = vi.spyOn(store, 'listDocumentHeaders')
    const probe = vi.spyOn(service.auth.backend!, 'checkAccess')
    const result = await service.searchAuthorized(user, { query: 'needle', mode: 'lexical', baseId: engineeringBaseId, filter: { docIds: [pubId, secretId], excludeDocIds: [secretId] } })
    expect(result.hits.map(hit => hit.docId)).toEqual([pubId])
    expect(enumerate).not.toHaveBeenCalled()
    expect(probe.mock.calls.flatMap(([, probes]) => probes.flatMap(p => p.parts)).includes('secret.md')).toBe(false)
  })

  it('withholds a formerly shared base if a later directory check overlaps its withdrawal', async () => {
    const { root, service } = await adFixture()
    const privateBase = await service.createBase({ name: 'withdrawn', config: { ownerId: 'dave', shared: true } })
    const cookie = await login(root, 'alice', 'alice-pw')
    let entered!: () => void, resume!: () => void
    const first = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { resume = resolve })
    vi.spyOn(service.auth.backend!, 'checkAccess').mockImplementationOnce(async (_ticket, probes) => {
      entered(); await gate; return probes.map(() => true)
    })
    const pending = call(root, 'GET', '/bases', { cookie })
    await first
    try { await service.renameBase(privateBase.id, { config: { shared: false }, description: 'private description' }) }
    finally { resume() }
    const result = await pending
    expect(result.status).toBe(200)
    expect(JSON.stringify(result.body.value)).not.toContain(privateBase.id)
  })

  it.each(['bases', 'documents', 'pipeline'])('aborts the bulk SMB checks for %s when the session ends', async kind => {
    const { root, service, engineeringBaseId } = await adFixture()
    const cookie = await login(root, 'alice', 'alice-pw')
    let entered!: () => void, cancelled = false
    const first = new Promise<void>(resolve => { entered = resolve })
    vi.spyOn(service.auth.backend!, 'checkAccess').mockImplementation(async (_ticket, probes, signal) => {
      if (!probes.some(probe => !probe.directory)) return probes.map(() => true)
      if (!signal) throw new Error('Missing bulk ACL cancellation')
      entered()
      return new Promise<boolean[]>((_resolve, reject) => signal.addEventListener('abort', () => {
        cancelled = true; reject(signal.reason)
      }, { once: true }))
    })
    const path = kind === 'bases' ? '/bases' : kind === 'documents' ? '/bases/' + engineeringBaseId + '/documents' : '/pipeline?baseId=' + engineeringBaseId
    const pending = call(root, 'GET', path, { cookie })
    await first
    await service.logout(tokenFromCookie(cookie))
    expect((await pending).status).toBe(401)
    expect(cancelled).toBe(true)
  })

  it.each(['pause', 'logout'])('cancels an in-flight source SMB helper on %s', async action => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-pause-share-')), path = join(dir, 'allowed.md')
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await writeFile(path, 'Approved bytes')
    const { root, service, engineeringBaseId } = await adFixture(dir), cookie = await login(root, 'dave', 'dave-pw')
    const user = service.auth.userForToken(tokenFromCookie(cookie)!)!
    let entered!: () => void, stopped = false
    const running = new Promise<void>(done => { entered = done })
    vi.spyOn(service.auth.backend!, 'checkAccess').mockImplementationOnce(async (_ticket, _probes, signal) => {
      if (!signal) throw new Error('Missing interruptible helper signal')
      entered()
      return new Promise<boolean[]>((_resolve, reject) => signal.addEventListener('abort', () => {
        stopped = true; reject(signal.reason)
      }, { once: true }))
    })
    const internals = service as unknown as { importSnapshot(base: string, path: string): Promise<{ release(): void }> }
    const pending = service.withSourceAccess(user, () => internals.importSnapshot(engineeringBaseId, path))
    const settled = pending.then(snapshot => { snapshot.release(); return true }, () => false)
    await running
    if (action === 'pause') {
      await service.pauseAllProcessing()
      expect(stopped).toBe(true)
      await service.resumeAllProcessing()
      expect(await settled).toBe(true)
    } else {
      await service.logout(tokenFromCookie(cookie))
      expect(await settled).toBe(false)
      expect(stopped).toBe(true)
    }
  }, 15_000)

  it('keeps the delegated session attached after the file snapshot and while its parser is parked', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-delegated-parser-')), path = join(dir, 'allowed.md')
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await writeFile(path, 'Delegated parser memo')
    const { root, service, engineeringBaseId: base } = await adFixture(dir)
    const cookie = await login(root, 'dave', 'dave-pw'), user = service.auth.userForToken(tokenFromCookie(cookie)!)!
    const internals = service as unknown as { store: import('../src/knowledge/store.js').Store;
      ingestPathFile(base: string, path: string, file: string): Promise<unknown>;
      extractDocumentText(input: { signal: AbortSignal }): Promise<unknown> }
    let admitted!: () => void, resume!: () => void, ended = false
    const ready = new Promise<void>(done => { admitted = done }), gate = new Promise<void>(done => { resume = done })
    const parse = internals.extractDocumentText.bind(service)
    vi.spyOn(internals, 'extractDocumentText').mockImplementationOnce(async input => {
      admitted(); await gate; ended = input.signal.aborted; return parse(input)
    })
    const task = service.withSourceAccess(user, () => internals.ingestPathFile(base, path, 'allowed.md'))
    const rejected = expect(task).rejects.toThrow()
    await ready
    expect(internals.store.findDocumentByFileName(base, 'allowed.md')?.processingAccountId).toBe('dave')
    try { await service.pauseAllProcessing(); await service.logout(tokenFromCookie(cookie)) } finally { resume(); await service.resumeAllProcessing() }
    await rejected
    expect(ended).toBe(true)
    expect(internals.store.findDocumentByFileName(base, 'allowed.md')).toBeUndefined()
  }, 15_000)

  it.each(['import', 'reindex'] as const)('requires renewed SMB file evidence when a delegated %s resumes', async mode => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-resumed-grant-')), path = join(dir, 'allowed.md')
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await writeFile(path, 'A file with a delegated processing grant')
    const { root, service, engineeringBaseId: base } = await adFixture(dir)
    const cookie = await login(root, 'dave', 'dave-pw'), user = service.auth.userForToken(tokenFromCookie(cookie)!)!
    const target = service as unknown as { store: import('../src/knowledge/store.js').Store;
      extractDocumentText(...args: unknown[]): Promise<unknown> }
    if (mode === 'reindex') await service.withSourceAccess(user, () => service.importFileFromPath(base, path))
    const id = target.store.findDocumentByFileName(base, 'allowed.md')?.id
    let started!: () => void, release!: () => void
    const seen = new Promise<void>(resolve => { started = resolve }), hold = new Promise<void>(resolve => { release = resolve })
    const extract = target.extractDocumentText.bind(target)
    vi.spyOn(target, 'extractDocumentText').mockImplementation(async (...args) => { started(); await hold; return extract(...args) })
    const attempt = service.withSourceAccess(user, async () => {
      if (id) return service.reindexDocument(id)
      return service.importFileFromPath(base, path)
    })
    const rejected = expect(attempt).rejects.toMatchObject({ status: 403 })
    await seen
    const pending = service.auth.backend!.checkAccess.bind(service.auth.backend!)
    const check = vi.spyOn(service.auth.backend!, 'checkAccess').mockImplementation(async (ticket, probes, signal) =>
      probes.some(file => file.digest) ? probes.map(() => false) : pending(ticket, probes, signal))
    try {
      await service.pauseAllProcessing()
      release()
      await service.resumeAllProcessing()
      await rejected
      expect(check.mock.calls.some(([, probes]) => probes.some(file => file.digest))).toBe(true)
      if (!id) expect(target.store.findDocumentByFileName(base, 'allowed.md')).toBeUndefined()
      else expect(target.store.getDocument(id)?.rawText).toContain('delegated processing grant')
    } finally { release(); check.mockRestore() }
  }, 15_000)

  it.each(['rescan', 'recovery'] as const)('can refresh an authorized edited SMB file during %s when its old digest is denied', async mode => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-changed-file-')), path = join(dir, 'allowed.md')
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await writeFile(path, 'Old source under yesterday’s digest.')
    const { root, service, engineeringBaseId: base } = await adFixture(dir)
    const cookie = await login(root, 'dave', 'dave-pw'), user = service.auth.userForToken(tokenFromCookie(cookie)!)!
    const internal = service as unknown as { store: Store; access: { clear(): void }; resumeInterruptedDocument(id: string): Promise<void> }
    await service.withSourceAccess(user, () => service.importFileFromPath(base, path, user.id))
    const old = internal.store.findDocumentBySourcePath(base, path)!
    const text = 'New source with an independent digest.'
    await writeFile(path, text)
    const liveDigest = createHash('sha256').update(text).digest('hex')
    const backend = service.auth.backend!, check = backend.checkAccess.bind(backend)
    const probe = vi.spyOn(backend, 'checkAccess').mockImplementation(async (ticket, files, signal) => {
      const allowed = await check(ticket, files, signal)
      return files.map((file, index) => allowed[index] === true && (!file.digest || file.digest === liveDigest))
    })
    internal.access.clear()
    expect(await service.canAccessDocument(user, old.id)).toBe(false)
    if (mode === 'rescan') {
      await service.withSourceAccess(user, () => service.importFileFromPath(base, path, user.id))
    } else {
      await internal.store.putDocument({ ...old, incomplete: true, processingAccountId: user.id })
      await internal.resumeInterruptedDocument(old.id)
    }
    const current = internal.store.getDocument(old.id)!
    expect(current.rawText).toBe(text)
    expect(current.sourceHash).toBe(liveDigest)
    expect(current.incomplete).toBeFalsy()
    expect(probe.mock.calls.some(([, files]) => files.some(file => file.digest === liveDigest))).toBe(true)
  }, 15_000)

  it('permits explicit administrator recovery of a delegated PDF with a lost submission reply', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-ad-retry-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, 'scan.pdf')
    await writeFile(path, '%PDF-1.7')
    const { root, service, engineeringBaseId: base } = await adFixture(dir)
    await service.setConfig({ documentProcessorProvider: 'mineru', mineruApiKey: 'fixture', imageCaptionProvider: 'off' })
    const remote = vi.spyOn(await import('../src/knowledge/mineru.js'), 'extractPdfWithMineru')
      .mockRejectedValueOnce(Object.assign(new Error('lost reply'), { code: 'submission_unknown' }))
      .mockResolvedValue('verified response')
    try {
      const sync = await login(root, 'dave', 'dave-pw')
      const settings = await login(root, 'editor', 'editor-pw')
      const admin = await login(root, 'bob', 'bob-pw')
      await call(root, 'POST', `/bases/${base}/import-path`, { cookie: sync, body: { path } })
      expect(remote).toHaveBeenCalledTimes(1)
      const row = service.listDocuments(base).find(doc => doc.title === 'scan.pdf')!
      const retry = (cookie: string, body = { mode: 'reparse' } as Record<string, string>) =>
        call(root, 'POST', `/documents/${row.id}/reindex`, { cookie, body })
      for (const cookie of [settings, sync]) expect((await retry(cookie)).status).toBe(403)
      expect((await retry(admin, {})).status).toBe(403)
      expect(remote).toHaveBeenCalledTimes(1)
      const result = await retry(admin)
      expect(result.status, JSON.stringify(result.body)).toBe(200)
      expect(remote).toHaveBeenCalledTimes(2)
      expect(service.getDocument(row.id).rawText).toBe('verified response')
    } finally { remote.mockRestore() }
  }, 15_000)

  it('preserves the unknown provider submission barrier on automatic AD path recovery', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-ad-processor-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, 'pub.md')
    const bytes = 'Previously submitted content'
    await writeFile(path, bytes)
    const { service, root, pubId: id } = await adFixture(dir)
    const internal = service as unknown as { store: Store; artifacts: import('../src/knowledge/artifacts.js').ArtifactRepository;
      resumeInterruptedDocument(id: string): Promise<void> }
    const doc = internal.store.getDocument(id)!
    await internal.store.putDocument({ ...doc, sourcePath: path, importedBy: 'dave', processingAccountId: 'dave', incomplete: true })
    await internal.artifacts.saveJob({ version: 1, baseId: doc.baseId, documentId: id, state: 'running',
      sourceHash: createHash('sha256').update(bytes).digest('hex'), fingerprint: 'prior', errorCode: 'submission_unknown',
      progress: { stage: 'parsing' }, updatedAt: 42 })
    await login(root, 'dave', 'dave-pw')
    const load = vi.spyOn(internal.artifacts, 'getJob')
    await internal.resumeInterruptedDocument(id)
    expect(load).toHaveBeenCalledWith(doc.baseId, id)
    expect(await internal.artifacts.getJob(doc.baseId, id)).toMatchObject({ updatedAt: 42, errorCode: 'submission_unknown' })
    expect(internal.store.getDocument(id)?.rawText).toBe(doc.rawText)
  })

  it('rejects the entire malformed document selection before preview, reindex or removal', async () => {
    const { service, root, pubId } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    const before = service.getDocumentHeader(pubId)
    const reindex = vi.spyOn(service, 'reindexDocuments')
    const remove = vi.spyOn(service, 'deleteDocuments')
    const preview = vi.spyOn(service, 'getDeleteImpacts')
    for (const ids of [[pubId, null], [pubId, 1], [pubId, '   '], [], undefined, pubId]) {
      for (const [method, url] of [
        ['POST', '/documents/delete-impact'], ['POST', '/documents/reindex'], ['DELETE', '/documents'],
      ] as const) {
        const reply = await call(root, method, url, { cookie, body: { ids } })
        expect.soft(reply.status, url + ' ' + JSON.stringify(ids)).toBe(400)
      }
    }
    for (const operation of [reindex, remove, preview]) expect(operation).not.toHaveBeenCalled()
    expect(service.getDocumentHeader(pubId)).toEqual(before)
  })

  it.each(['single', 'bulk', 'base'])('records a caller-scoped receipt for %s deletion', async kind => {
    const { service, root, engineeringBaseId: baseId } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    const id = (await service.addTextDocument({ baseId, title: 'delete', content: 'test' })).id
    const target = kind === 'base' ? '/bases/' + baseId : kind === 'bulk' ? '/documents' : '/documents/' + id
    const operationId = 'tracked-delete-' + kind
    const req = { cookie, body: { operationId, ...(kind === 'bulk' ? { ids: [id] } : {}) } }
    const reply = await call(root, 'DELETE', target, req)
    expect(reply.status).toBe(200)
    const read = (cookie: string) => call(root, 'GET', '/operations/' + operationId, { cookie })
    expect((await read(cookie)).body.value).toEqual({ state: 'completed', result: reply.body.value })
    expect((await read(await login(root, 'alice', 'alice-pw'))).body.value).toEqual({ state: 'unknown' })
    expect((await call(root, 'DELETE', target, req)).status).toBe(409)
  })

  it('binds recursive confirmation to the previewed roots and descendants', async () => {
    const { service, root, engineeringBaseId: baseId, noteId } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    const folder = await service.createDirectory(baseId, 'reviewed')
    const add = (title: string) => service.addTextDocument({ baseId, title, content: title, parentDirectoryId: folder.id })
    const leaf = await add('original')
    const ids = [folder.id, leaf.id, noteId]
    const preview = async () => {
      const reply = await call(root, 'POST', '/documents/delete-impact', { cookie, body: { ids } })
      expect(reply.status, JSON.stringify(reply.body)).toBe(200)
      const impacts = reply.body.value as { documentId: string; revision: string }[]
      expect(impacts).toHaveLength(2)
      return Object.fromEntries(impacts.map(item => [item.documentId, item.revision]))
    }
    const remove = (revisions: Record<string, string>) => call(root, 'DELETE', '/documents',
      { cookie, body: { ids, recursive: true, revisions } })
    const before = await preview()
    const single = `/documents/${folder.id}`
    expect((await call(root, 'DELETE', single + '?recursive=true', { cookie })).status).toBe(400)
    const added = await add('arrived during confirmation')
    expect((await remove(before)).status).toBe(409)
    expect((await call(root, 'DELETE', single, { cookie, body: {
      recursive: true, revisions: { [folder.id]: before[folder.id] },
    } })).status).toBe(409)
    expect(service.getDocument(added.id).title).toBe('arrived during confirmation')
    expect(service.getDocument(noteId)).toBeDefined()
    expect((await remove(await preview())).body.value).toEqual({ roots: 2, deleted: 4 })
  })

  it('does not apply global operations to paths with an extra segment', async () => {
    const { root, service, engineeringBaseId } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    const config = service.getConfig()
    const enabled = service.isEnabled()
    const groups = service.listGroups()
    for (const [method, url, body] of [
      ['PUT', '/config', { topK: 1 }], ['PUT', '/knowledge-toggle', { enabled: !enabled }],
      ['POST', '/groups', { name: 'Unrequested' }], ['GET', '/stats', undefined],
      ['GET', '/local-models', undefined], ['GET', '/embeddings/status', undefined],
    ] as const) {
      const path = url + '/' + engineeringBaseId
      expect.soft((await call(root, method, path, { cookie, body })).status, path).toBe(404)
    }
    expect(service.getConfig()).toEqual(config)
    expect(service.isEnabled()).toBe(enabled)
    expect(service.listGroups()).toEqual(groups)
  })

  it('validates nested settings before resolving or publishing a configuration', async () => {
    const { root, service, engineeringBaseId } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    const path = '/bases/' + engineeringBaseId
    const before = service.getConfigFor(engineeringBaseId)
    for (const config of [{ rerankModel: 42 }, { embeddingModel: {} }, { smartChunk: 'false' }, { topK: [] }]) {
      for (const [method, url] of [['PUT', '/config'], ['POST', '/bases'], ['PATCH', path], ['POST', path + '/restore']] as const) {
        const body = method === 'PUT' ? config : { name: 'invalid settings', config }
        const result = await call(root, method, url, { cookie, body })
        expect(result.status, method + ' ' + url + ' ' + JSON.stringify(body)).toBe(400)
        expect(result.body.error?.code).toBe('invalid_request')
      }
    }
    expect(service.getConfigFor(engineeringBaseId)).toEqual(before)
    for (const topK of [3, null, 4, '']) {
      expect((await call(root, 'PATCH', path, { cookie, body: { config: { topK } } })).status).toBe(200)
      expect(service.getConfigFor(engineeringBaseId).topK).toBe(topK || before.topK)
    }
  })

  it('rejects malformed config and restore names before dispatching a library change', async () => {
    const { root, service, engineeringBaseId } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    const create = vi.spyOn(service, 'createBaseFor')
    const update = vi.spyOn(service, 'renameBase')
    const restore = vi.spyOn(service, 'restoreBase')
    const path = '/bases/' + engineeringBaseId
    for (const body of [null, [], false, { name: 42 }, ...[null, 42, false, [], 'bad'].map(config => ({ name: 'Test', config }))]) {
      for (const [method, url] of [['POST', '/bases'], ['PATCH', path], ['POST', path + '/restore']] as const) {
        const response = await call(root, method, url, { cookie, body })
        expect(response.status, method + ' ' + url + ' ' + JSON.stringify(body)).toBe(400)
        expect(response.body.error?.code).toBe('invalid_request')
      }
    }
    expect(create).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
    expect(restore).not.toHaveBeenCalled()
  })

  it('rejects non-text base metadata on creation and update', async () => {
    const { root, engineeringBaseId } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    for (const field of ['description', 'name', 'group']) {
      const body = { name: 'Notes', [field]: 42 }
      for (const method of ['POST', 'PATCH'] as const) {
        const result = await call(root, method, method === 'POST' ? '/bases' : '/bases/' + engineeringBaseId, { cookie, body })
        expect(result.status, method + ' ' + field).toBe(400)
        expect(result.body.error?.code).toBe('invalid_request')
      }
    }
  })

  it('rejects missing or ambiguous document inputs before creating a placeholder', async () => {
    const { root, service, engineeringBaseId: base } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    const existing = service.listDocuments(base).map(row => row.id)
    const files = [{ fileName: 'first.txt', contentBase64: 'YQ==' }, { fileName: 'empty.txt', contentBase64: '' }]
    for (const path of [`/bases/${base}/files-batch`, '/import']) {
      for (const conflict of ['detect', 'replace']) {
        const empty = await call(root, 'POST', path, { cookie, body: { baseId: base, files: [], conflict } })
        expect(empty.status, path).toBe(400)
        expect(empty.body.error?.code).toBe('invalid_request')
      }
      const response = await call(root, 'POST', path, { cookie, body: { baseId: base, files } })
      expect(response.status).toBe(400)
    }
    for (const body of [{}, { content: '  ' }, { content: 5 }, { contentBase64: 'YQ==' },
      { fileName: 'doc.zip', contentBase64: 'YQ==' }, { fileName: 'doc.txt', contentBase64: '' },
      { url: '', content: 'example' }, { content: 'x', contentBase64: 'YQ==', fileName: 'doc.txt' }]) {
      const response = await call(root, 'POST', `/bases/${base}/documents`, { cookie, body })
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(response.body.error?.code).toBe('invalid_request')
    }
    expect(service.listDocuments(base).map(row => row.id)).toEqual(existing)
  })

  it('returns the complete account controls after each one-field edit', async () => {
    const { root, service } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    const update = async (body: unknown) => (await call(root, 'PATCH', '/admin/users/alice', { cookie, body })).body.value
    expect(await update({ storageLimitBytes: 1234 })).toEqual({ userId: 'alice', disabled: false, storageLimitBytes: 1234 })
    const oversized = await call(root, 'PATCH', '/admin/users/alice', {
      cookie, body: { disabled: true, storageLimitBytes: Number.MAX_SAFE_INTEGER + 1 },
    })
    expect(oversized.status).toBe(400)
    expect(() => service.setUserControls('alice', { storageLimitBytes: 1e16 })).toThrow('storageLimitBytes')
    expect((await service.usageOverview()).users.find(user => user.userId === 'alice'))
      .toMatchObject({ disabled: false, storageLimitBytes: 1234 })
    expect(await update({ disabled: true })).toEqual({ userId: 'alice', disabled: true, storageLimitBytes: 1234 })
    const row = (await service.usageOverview()).users.find(user => user.userId === 'alice')
    expect(row?.disabled).toBe(true)
    expect(row?.storageLimitBytes).toBe(1234)
    expect(await update({ storageLimitBytes: null })).toEqual({ userId: 'alice', disabled: true, storageLimitBytes: null })
  })

  it('reports invalid group and account changes as client errors', async () => {
    const { root } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    const update = async (method: string, path: string, body: unknown) => (await call(root, method, path, { cookie, body })).status
    expect(await update('POST', '/groups', { name: ' ' })).toBe(400)
    expect(await update('POST', '/groups', { name: 'fiscal' })).toBe(200)
    expect(await update('POST', '/groups', { name: 'fiscal' })).toBe(409)
    expect(await update('PATCH', '/groups', { from: 'missing', to: 'fiscal' })).toBe(404)
    for (const id of ['bob', 'local-admin', 'public', 'service']) {
      expect(await update('PATCH', '/admin/users/' + id, { disabled: true })).toBe(409)
    }
  })

  it('preserves an unavailable invocation selection across AD power changes', async () => {
    const { root, service, engineeringBaseId } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    await service.setInvocationSettings({ enabled: true, enabledBaseIds: ['deleted-base'] })
    for (const enabled of [true, false, true]) {
      const response = enabled === service.isEnabled()
        ? await call(root, 'GET', '/knowledge-toggle', { cookie })
        : await call(root, 'PUT', '/knowledge-toggle', { cookie, body: { enabled } })
      expect(response.body).toMatchObject({ value: { enabled, hasSelection: true, enabledBaseIds: [] } })
      expect(service.resolveInvocationScope().enabled).toEqual([])
    }
    for (const selected of [true, false]) {
      const result = await call(root, 'PUT', '/knowledge-toggle', { cookie, body: { baseId: engineeringBaseId, selected } })
      expect(result.body).toMatchObject({ value: { enabled: true, hasSelection: true, enabledBaseIds: selected ? [engineeringBaseId] : [] } })
      expect(service.getEnabledBaseIds()).toEqual(selected ? ['deleted-base', engineeringBaseId] : ['deleted-base'])
    }
    await call(root, 'PUT', '/knowledge-toggle', { cookie, body: { enabledBaseIds: [] } })
    expect(service.resolveInvocationScope().enabled.some(base => base.id === engineeringBaseId)).toBe(true)
  })

  it('allows a sync-only AD login without granting panel reads', async () => {
    const { root } = await adFixture()
    const cookie = await login(root, 'dave', 'dave-pw')
    expect((await call(root, 'GET', '/auth/status', { cookie })).body.value).toMatchObject({
      signedIn: true, user: { permissions: ['sync'] },
    })
    expect((await call(root, 'GET', '/bases', { cookie })).status).toBe(403)
  })

  it('requires sync on AD source changes and records the initiating administrator', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-ad-binding-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, 'revision.md')
    await writeFile(path, 'updated original')
    const { root, service, engineeringBaseId: baseId, pubId: sourceId } = await adFixture(dir)
    const operationId = 'source-move-test-1234'
    const change = (cookie: string) => call(root, 'POST', `/bases/${baseId}/source-path`, { cookie, body: { sourceId, path, operationId } })
    const receipt = (cookie: string) => call(root, 'GET', `/maintenance/${operationId}`, { cookie })
    const internal = service as unknown as { store: Store }
    const writes = vi.spyOn(internal.store, 'putDocument')
    const bob = await login(root, 'bob', 'bob-pw')
    const editor = await login(root, 'editor', 'editor-pw')
    for (const [id, target, status] of [[sourceId, 'relative', 400], [sourceId, dir, 400], ['missing', path, 404]] as const) {
      const invalid = await call(root, 'POST', `/bases/${baseId}/source-path`, { cookie: bob, body: { sourceId: id, path: target } })
      expect(invalid.status, JSON.stringify(invalid.body)).toBe(status)
    }
    expect((await change(editor)).status).toBe(403)
    expect(writes).not.toHaveBeenCalled()
    const allowed = await change(bob)
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200)
    expect((await receipt(bob)).body).toMatchObject({ value: { state: 'completed', result: { set: 1 } } })
    expect((await receipt(editor)).body).toMatchObject({ value: { state: 'failed' } })
    expect((await receipt(await login(root, 'alice', 'alice-pw'))).status).toBe(403)
    expect((await change(bob)).status).toBe(409)
    const marker = writes.mock.calls.map(([doc]) => doc).find(doc => doc.id === sourceId && doc.incomplete)
    expect(marker).toMatchObject({ processingAccountId: 'bob', processingAsAdmin: true })
  })

  it('defers an interrupted first folder binding until the initiating administrator returns', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-first-bind-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, 'match.md')
    const text = 'previously uploaded content'
    await writeFile(path, text)
    const { root, service, engineeringBaseId: baseId } = await adFixture(dir)
    const folder = await service.createDirectory(baseId, 'published')
    const old = await service.addFileDocument({ baseId, parentDirectoryId: folder.id, fileName: 'match.md',
      contentBase64: Buffer.from(text).toString('base64') })
    await service.waitForIdle()
    const cookie = await login(root, 'bob', 'bob-pw')
    const binding = await call(root, 'POST', `/bases/${baseId}/source-path`, { cookie, body: { sourceId: folder.id, path: dir } })
    expect(binding.status, JSON.stringify(binding.body)).toBe(200)
    const internal = service as unknown as { store: Store; recoverStartupDocuments(ids: string[]): Promise<void> }
    const writes = vi.spyOn(internal.store, 'putDocument')
    const sync = await call(root, 'POST', `/documents/${folder.id}/reindex`, { cookie, body: {} })
    expect(sync.status, JSON.stringify(sync.body)).toBe(200)
    const [marker, candidate] = writes.mock.calls.find(([doc]) => doc.id === old.id && doc.incomplete) ?? []
    expect(marker).toMatchObject({ processingAccountId: 'bob', processingAsAdmin: true })
    expect(marker!.sourcePath).toBeUndefined()
    expect(candidate?.sourcePath).toBe(path)
    await call(root, 'POST', '/auth/logout', { cookie })
    await rm(path)
    await internal.store.putDocument(marker!, candidate)
    await internal.recoverStartupDocuments([old.id])
    expect(internal.store.getDocument(old.id)).toMatchObject({ incomplete: true, processingAccountId: 'bob' })
    expect(internal.store.getDocument(old.id)?.sourcePath).toBeUndefined()
  })

  it.each(['startup', 'manual'])('resumes stored rechunk without granting the settings operator sync on %s', async mode => {
    const { root, service, pubId } = await adFixture()
    const cookie = await login(root, 'editor', 'editor-pw')
    const internal = service as unknown as { store: Store; recoverStartupDocuments(ids: string[]): Promise<void>; importSnapshot(): Promise<unknown> }
    const live = vi.spyOn(internal, 'importSnapshot')
    const writes = vi.spyOn(internal.store, 'putDocument')
    const retry = (body: object) => call(root, 'POST', `/documents/${pubId}/reindex`, { cookie, body })
    expect((await retry({ mode: 'reparse' })).status).toBe(403)
    expect((await retry({ mode: 'rechunk' })).status).toBe(200)
    const marker = writes.mock.calls.map(([doc]) => doc).find(doc => doc.id === pubId && doc.incomplete)!
    expect(marker).toMatchObject({ processingAccountId: 'editor', processingAsAdmin: true, processingRechunk: true })
    await internal.store.putDocument(marker)
    if (mode === 'manual') expect((await retry({})).status).toBe(200)
    else await internal.recoverStartupDocuments([pubId])
    expect(internal.store.getDocument(pubId)?.incomplete).toBeFalsy()
    expect(internal.store.getDocument(pubId)?.processingRechunk).toBeUndefined()
    expect(live).not.toHaveBeenCalled()
  })

  it.each(['startup', 'manual', 'bulk', 'damaged', 'base'])('recovers an administrator path import without a delegated localRoot on %s', async mode => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-admin-restart-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, 'original.md')
    await writeFile(path, 'Verified original host path')
    const { root, service } = await adFixture()
    const base = await service.createBase({ name: 'Implicit mount', config: {
      smb: { server: 'dc1.kb.example', share: 'Data', prefix: 'Engineering', verifyFiles: true },
    } })
    const cookie = await login(root, 'bob', 'bob-pw')
    const internal = service as unknown as { store: Store; recoverStartupDocuments(ids: string[]): Promise<void> }
    const writes = vi.spyOn(internal.store, 'putDocument')
    const imported = await call(root, 'POST', `/bases/${base.id}/import-directory-tree`, { cookie, body: { path: dir } })
    expect(imported.status).toBe(200)
    await service.waitForIdle()
    const marker = writes.mock.calls.map(([doc]) => doc).find(doc => doc.fileName === 'original.md' && doc.incomplete)!
    expect(marker).toMatchObject({ processingAccountId: 'bob', processingAsAdmin: true })
    expect(internal.store.getDocument(marker.id)!.processingAsAdmin).toBeUndefined()
    await internal.store.putDocument(marker)
    await expect(service.reindexDocument(marker.id)).rejects.toMatchObject({ status: 403 })
    if (mode === 'startup') {
      const recovered = await internal.store.recoverInterruptedImports(Date.now() + 1)
      expect(recovered.resume).toContain(marker.id)
      await internal.recoverStartupDocuments(recovered.resume)
    } else {
      const route = mode === 'manual' ? `/documents/${marker.id}/reindex` : mode === 'bulk'
        ? '/documents/reindex' : `/bases/${base.id}/reindex`
      const retried = await call(root, 'POST', route, { cookie, body: { ids: [marker.id], damagedOnly: mode === 'damaged' } })
      expect(retried.status, JSON.stringify(retried.body)).toBe(200)
      if (mode === 'bulk') expect(retried.body.value).toMatchObject({ reindexed: 1, failed: 0 })
      if (mode === 'base' || mode === 'damaged') {
        const { jobId } = retried.body.value as { jobId: string }
        const status = () => service.reindexJobStatus(jobId)
        await vi.waitFor(() => expect(status()?.done).toBe(true))
        expect(status()?.errors).toEqual([])
      }
    }
    const completed = internal.store.getDocument(marker.id)!
    expect(completed.rawText).toContain('Verified original host path')
    expect(completed.incomplete).toBeFalsy()
    expect(completed.processingAsAdmin).toBeUndefined()
  })

  it('resumes a verified administrator host import outside the delegated mount after sign-in', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-admin-host-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    vi.stubEnv('DSH_HOME', dir)
    try {
      const { root, service, engineeringBaseId: baseId } = await adFixture()
      const source = join(dir, 'source')
      await mkdir(source)
      await writeFile(join(source, 'host.md'), 'Saved host import')
      const internal = service as unknown as {
        resumeStore: import('../src/knowledge/import-resume.js').DirectoryImportResumeStore
        queueResumePass(): Promise<void>; resumePass: Promise<void>
      }
      await internal.resumePass
      const jobId = 'admin-host'
      await internal.resumeStore.remember({ jobId, kind: 'flat', baseId, path: source,
        importedBy: 'bob', processingAsAdmin: true })
      await internal.queueResumePass()
      expect(await internal.resumeStore.owned(jobId)).toBeDefined()
      await login(root, 'bob', 'bob-pw')
      await internal.resumePass
      expect(service.directoryImportStatus(jobId)).toMatchObject({ done: true, imported: 1, errors: [] })
      expect(await internal.resumeStore.owned(jobId)).toBeUndefined()
    } finally { vi.unstubAllEnvs() }
  })

  it('retains the original path admission mode across AD role changes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-directory-ad-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    vi.stubEnv('DSH_HOME', dir)
    try {
      const { root, service, engineeringBaseId: baseId } = await adFixture(dir)
      const internal = service as unknown as {
        resumeStore: import('../src/knowledge/import-resume.js').DirectoryImportResumeStore
        queueResumePass(): Promise<void>; resumePass: Promise<void>; resumeDirectoryImport(): Promise<void>
        sourceActor: { getStore(): { id: string } | undefined }
      }
      await internal.resumePass
      const dispatched: Array<string | undefined> = []
      vi.spyOn(internal, 'resumeDirectoryImport').mockImplementation(async () => {
        dispatched.push(internal.sourceActor.getStore()?.id)
      })
      for (const [account, admin] of [['dave', true], ['bob', false]] as const) {
        await internal.resumeStore.remember({ jobId: account, kind: 'flat', baseId, path: dir,
          importedBy: account, processingAsAdmin: admin })
      }
      await internal.queueResumePass()
      await login(root, 'dave', 'dave-pw')
      await internal.resumePass
      expect(dispatched).toEqual([])
      expect(await internal.resumeStore.owned('dave')).toMatchObject({ processingAsAdmin: true, attempts: 0 })
      await login(root, 'bob', 'bob-pw')
      await internal.resumePass
      expect(dispatched).toEqual(['bob'])
      expect(service.processingStatus().waitingForSignIn?.jobs).toBe(1)
    } finally { vi.unstubAllEnvs() }
  })

  it('keeps new intent out of the boot inventory across an early AD sign-in', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-live-ad-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    vi.stubEnv('DSH_HOME', dir)
    try {
      const { root, service, engineeringBaseId: baseId } = await adFixture(dir)
      const internal = service as unknown as {
        newJobsDuringRecovery?: Set<string>
        resumeStore: import('../src/knowledge/import-resume.js').DirectoryImportResumeStore
        rememberResumeJob(input: import('../src/knowledge/import-resume.js').ResumeRecordInput): Promise<void>
        rememberSignInWait(jobId: string, account: string, baseId: string): void
        queueResumePass(account?: string): Promise<void>; resumeDirectoryImport(): Promise<void>
      }
      await service.waitForIdle()
      await login(root, 'bob', 'bob-pw')
      // Reproduce the interval after a deferred document is resumed by
      // sign-in but before boot has inventoried the directory plans.
      internal.newJobsDuringRecovery = new Set()
      const resume = vi.spyOn(internal, 'resumeDirectoryImport').mockResolvedValue(undefined)
      await internal.queueResumePass('bob')
      const jobId = 'live-tree'
      const intent = { jobId, kind: 'tree' as const, sourceId: 'tree-root', path: dir,
        baseId, importedBy: 'bob', processingAsAdmin: true }
      await internal.rememberResumeJob(intent)
      vi.spyOn(internal.resumeStore, 'remember').mockRejectedValueOnce(new Error('checkpoint failed'))
      await expect(internal.rememberResumeJob(intent)).rejects.toThrow('Could not save')
      await internal.queueResumePass()
      expect(resume).not.toHaveBeenCalled()
      expect(await internal.resumeStore.owned(jobId)).toMatchObject({ attempts: 0 })
      // Explicit account recovery is allowed for the same live job once
      // the original workers have suspended and requested a new sign-in.
      internal.rememberSignInWait(jobId, 'bob', baseId)
      await internal.queueResumePass('bob')
      expect(resume).toHaveBeenCalledTimes(1)
    } finally { vi.unstubAllEnvs() }
  })

  it.each([true, false])('counts a recovered AD revision once with sign-in before the startup scan (%s)', async early => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-reindex-ad-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, 'pub.md')
    await writeFile(path, 'Resumed administrative import')
    vi.stubEnv('DSH_HOME', dir)
    try {
      const { root, service, engineeringBaseId: baseId, pubId: id } = await adFixture(dir)
      const internal = service as unknown as { store: Store; resumeStore: import('../src/knowledge/import-resume.js').DirectoryImportResumeStore
        queueResumePass(): Promise<void>; recoverStartupDocuments(ids: string[]): Promise<void>; resumePass: Promise<void>
        extractDocumentText(): Promise<unknown> }
      await internal.resumePass
      const doc = internal.store.getDocument(id)!
      await internal.store.putDocument({ ...doc, sourcePath: path, processingAccountId: 'bob',
        processingAsAdmin: true, reindexPrior: 'indexed', incomplete: true })
      const migrated = 'non-ad-plan'
      await internal.resumeStore.remember({ jobId: migrated, baseId, kind: 'reindex', path: dir,
        importedBy: 'local-admin', requiresAD: false, plan: { mode: 'damaged', roots: [id] } })
      await internal.queueResumePass()
      expect(service.reindexJobStatus(migrated)).toMatchObject({ suspended: true, authModeChanged: true })
      expect(await internal.resumeStore.owned(migrated)).toMatchObject({ attempts: 0 })
      await service.cancelReindexJob(migrated)
      const jobId = 'paused-admin-reindex'
      await internal.resumeStore.remember({ jobId, baseId, kind: 'reindex', path: dir, importedBy: 'bob', plan: { mode: 'full', roots: [id] } })
      const parse = vi.spyOn(internal, 'extractDocumentText')
      if (early) await login(root, 'bob', 'bob-pw')
      await internal.recoverStartupDocuments([id])
      await internal.queueResumePass()
      if (!early) {
        await login(root, 'operator', 'operator-pw')
        await internal.resumePass
        expect((await internal.resumeStore.owned(jobId))?.attempts).toBe(0)
        expect(service.reindexJobStatus(jobId)).toMatchObject({ suspended: true, done: true, unprocessed: 1 })
        expect(service.importJobs()).toContainEqual(expect.objectContaining({ jobId, suspended: true }))
        expect(service.processingStatus().waitingForSignIn).toEqual({ jobs: 1, documents: 1 })
        await login(root, 'bob', 'bob-pw')
        await internal.resumePass
      }
      expect(service.reindexJobStatus(jobId)).toMatchObject({ done: true, imported: 1, errors: [] })
      expect(internal.store.getDocument(id)?.rawText).toBe('Resumed administrative import')
      expect(parse).toHaveBeenCalledTimes(1)
      expect(await internal.resumeStore.owned(jobId)).toBeUndefined()
      expect(service.processingStatus().waitingForSignIn).toEqual({ jobs: 0, documents: 0 })
    } finally { vi.unstubAllEnvs() }
  })

  it.each(['fresh', 'published', 'parse'])('settles delegated %s recovery once after sign-in', async mode => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-resume-ad-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, 'pub.md')
    const bytes = Buffer.from('New searchable evidence. '.repeat(600))
    await writeFile(path, bytes)
    const { root, service, engineeringBaseId: baseId, pubId } = await adFixture(dir)
    const internal = service as unknown as { store: Store; deferredDocuments: Map<string, string>
      recoverStartupDocuments(ids: string[]): Promise<void>; resumePass: Promise<void>; extractDocumentText(): Promise<unknown> }
    const store = internal.store
    const old = store.getDocument(pubId)!
    const id = mode === 'published' ? pubId : crypto.randomUUID()
    const rawFilePath = mode === 'published' ? old.rawFilePath! : await store.raw!.write(baseId, id, '.md', bytes)
    const seed = mode === 'published' ? { ...old, reindexPrior: 'indexed' as const }
      : { id, baseId, title: 'pub.md', sourceType: 'file' as const, fileName: 'pub.md',
        createdAt: Date.now(), updatedAt: Date.now(), charCount: 0, chunkCount: 0, sourceHash: createHash('sha256').update(bytes).digest('hex') }
    await store.putDocument({ ...seed, sourcePath: path, rawFilePath, incomplete: true, importedBy: 'dave',
      processingAccountId: 'dave', processingQuotaEnforced: true })
    const quota = (await service.beginStorageQuota('dave'))!
    const prior = quota.usedBytes
    service.setUserControls('dave', { storageLimitBytes: prior })
    if (mode === 'parse') vi.spyOn(internal, 'extractDocumentText').mockRejectedValueOnce(new Error('unreadable input'))
    await internal.recoverStartupDocuments([id])
    expect(internal.deferredDocuments.get(id)).toBe('dave')
    await login(root, 'dave', 'dave-pw')
    await internal.resumePass
    expect(internal.deferredDocuments.has(id)).toBe(false)
    if (mode === 'fresh') {
      expect(store.getDocument(id)).toBeUndefined()
      expect(await store.raw!.size(rawFilePath)).toBeNull()
      expect(quota.usedBytes).toBe(0)
    } else {
      expect(quota.usedBytes).toBe(prior)
      if (mode === 'published') expect(store.getDocument(id)).toMatchObject({ rawText: old.rawText, chunkCount: old.chunkCount })
      else expect(store.getDocument(id)).toMatchObject({ errorCode: 'parse_failed', incomplete: false })
    }
  })

  it.each(['enabled', 'opt-out', 'legacy', 'quota-pause'])('waits for the delegated account and re-verifies the source after startup (%s)', async mode => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-delegated-recovery-')), path = join(dir, 'pub.md')
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await writeFile(path, 'The newly verified source.')
    const { root, service, pubId: id } = await adFixture(dir)
    const internal = service as unknown as { store: import('../src/knowledge/store.js').Store;
      recoverStartupDocuments(ids: string[]): Promise<void>; resumePass: Promise<void> }
    const old = internal.store.getDocument(id)!
    await internal.store.putDocument({ ...old, sourcePath: path, processingAccountId: 'dave', importedBy: 'dave', incomplete: true,
      ...(mode === 'quota-pause' ? { processingQuotaEnforced: true } : {}) })
    if (mode === 'legacy' || mode === 'opt-out') {
      await service.setConfig({ resumeInterruptedOnStartup: false })
      await internal.recoverStartupDocuments([id])
      const parked = internal.store.getDocument(id)!
      expect(parked).toMatchObject({ processingAccountId: 'dave', incomplete: true, errorCode: 'interrupted' })
      if (mode === 'legacy') await internal.store.putDocument({ ...parked, incomplete: undefined })
      await service.setConfig({ resumeInterruptedOnStartup: true })
    }
    const recovered = await internal.store.recoverInterruptedImports(Date.now() + 1)
    expect(recovered.resume).toContain(id)
    await internal.recoverStartupDocuments(recovered.resume)
    await login(root, 'bob', 'bob-pw')
    await internal.resumePass
    expect(internal.store.getDocument(id)?.rawText).toBe(old.rawText)
    const probe = vi.spyOn(service.auth.backend!, 'checkAccess')
    if (mode === 'quota-pause') {
      const begin = service.beginStorageQuota.bind(service)
      vi.spyOn(service, 'beginStorageQuota').mockImplementationOnce(async (...args) => {
        const quota = await begin(...args)
        await service.pauseAllProcessing()
        return quota
      })
    }
    await login(root, 'dave', 'dave-pw')
    if (mode === 'quota-pause') {
      try {
        await vi.waitFor(() => expect(service.processingStatus().paused).toBe(true))
        await new Promise(resolve => setImmediate(resolve))
        expect(internal.store.getDocument(id)?.incomplete).toBe(true)
      } finally { await service.resumeAllProcessing() }
    }
    await internal.resumePass
    const final = internal.store.getDocument(id)!
    expect(final.rawText).toBe('The newly verified source.')
    expect(final.incomplete).toBeFalsy()
    expect(final.processingAccountId).toBeUndefined()
    expect(probe.mock.calls.some(([, probes]) => probes.some(item => item.digest === final.sourceHash))).toBe(true)
  }, 15_000)

  it('applies prefilter ACLs before ranking and still hides denied documents', async () => {
    const { root, engineeringBaseId, pubId, secretId, noteId } = await adFixture()
    const alice = await login(root, 'alice', 'alice-pw')
    for (const scope of [{ baseId: engineeringBaseId, baseIds: [] }, { baseId: engineeringBaseId, baseIds: ['other'] }, { baseId: '' }]) {
      const bad = await call(root, 'POST', '/search', { cookie: alice, body: { query: 'needle', ...scope } })
      expect(bad.status).toBe(400)
    }
    const search = await call(root, 'POST', '/search', { cookie: alice, body: { query: 'needle', baseId: engineeringBaseId, topK: 10 } })
    expect(search.status).toBe(200)
    const value = search.body.value as { hits: Array<{ docId: string }>; acl?: { mode: string; hidden: number } }
    expect(value.acl?.mode).toBe('prefilter')
    const hitIds = new Set(value.hits.map(hit => hit.docId))
    expect(hitIds.has(secretId)).toBe(false)
    expect(hitIds.has(pubId)).toBe(true)
    expect([...hitIds].every(id => id === pubId || id === noteId)).toBe(true)
    expect(value.acl?.hidden).toBeGreaterThanOrEqual(1)
  }, 30_000)

  it('requires the base directory grant even for internal notes in a restricted share', async () => {
    const { service, root, engineeringBaseId, noteId } = await adFixture()
    const alice = await login(root, 'alice', 'alice-pw')
    const user = service.auth.userForToken(tokenFromCookie(alice)!)!
    expect((await service.search({ query: 'needle', baseId: engineeringBaseId })).hits).toHaveLength(0)
    expect(await service.canAccessDocument(undefined, noteId)).toBe(false)
    await service.renameBase(engineeringBaseId, { config: { smb: { server: 'dc1.kb.example', share: 'Data', prefix: 'HR', localRoot: '/srv/hr' } } })
    expect((await service.filterDocumentIds(user, [noteId])).size).toBe(0)
    expect((await call(root, 'GET', `/documents/${noteId}`, { cookie: alice })).status).toBe(404)
    expect((await service.searchAuthorized(user, { query: 'needle', baseId: engineeringBaseId })).hits).toHaveLength(0)
  })

  it('revokes all sessions when disabled, even if the user is immediately re-enabled', async () => {
    const { service, root } = await adFixture()
    const cookies = await Promise.all([login(root, 'alice', 'alice-pw'), login(root, 'alice', 'alice-pw')])
    service.setUserControls('alice', { disabled: true })
    service.setUserControls('alice', { disabled: false })
    for (const cookie of cookies) expect((await call(root, 'GET', '/bases', { cookie })).status).toBe(401)
    expect((await call(root, 'GET', '/bases', { cookie: await login(root, 'alice', 'alice-pw') })).status).toBe(200)
  })

  it('keeps private-base progress, restore and ownership scoped to the owner', async () => {
    const { service, root } = await adFixture()
    const alice = await login(root, 'alice', 'alice-pw')
    const bob = await login(root, 'bob', 'bob-pw')
    const carol = await login(root, 'carol', 'carol-pw')

    const created = await call(root, 'POST', '/bases', { cookie: alice, body: { name: 'alice-private' } })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const privateBaseId = (created.body.value as { id: string }).id
    const upload = await call(root, 'POST', `/bases/${privateBaseId}/files-batch`, {
      cookie: alice,
      body: { files: [{ fileName: 'diary.md', contentBase64: Buffer.from('needle private diary').toString('base64') }] },
    })
    expect(upload.status, JSON.stringify(upload.body)).toBe(200)
    await service.waitForIdle()

    // Progress is a read of the base: a non-owner sees the same 404 as a
    // missing base, including the settings administrator.
    expect((await call(root, 'GET', `/pipeline?baseId=${privateBaseId}`, { cookie: carol })).status).toBe(404)
    expect((await call(root, 'GET', `/pipeline?baseId=${privateBaseId}`, { cookie: bob })).status).toBe(404)

    // Restore re-embeds every document and copies its raw bytes, so it must not
    // be a way for the administrator to read a private base.
    const restore = await call(root, 'POST', `/bases/${privateBaseId}/restore`, { cookie: bob, body: { name: 'stolen' } })
    expect(restore.status).toBe(404)

    // Ownership is not transferable through a config patch.
    const patch = await call(root, 'PATCH', `/bases/${privateBaseId}`, { cookie: bob, body: { config: { ownerId: 'bob' } } })
    expect(patch.status).toBe(400)
    expect((await call(root, 'GET', `/bases/${privateBaseId}/documents`, { cookie: bob })).status).toBe(404)
    const ownedDocs = await call(root, 'GET', `/bases/${privateBaseId}/documents`, { cookie: alice })
    expect(ownedDocs.status).toBe(200)
    expect((ownedDocs.body.value as Array<{ title: string }>).map(document => document.title)).toEqual(['diary.md'])

    // Generic id filters used by list/progress endpoints apply the same rule.
    const carolUser = service.auth.userForToken(tokenFromCookie(carol)!)!
    const aliceUser = service.auth.userForToken(tokenFromCookie(alice)!)!
    const privateDocumentId = (ownedDocs.body.value as Array<{ id: string }>)[0]!.id
    const nameCollision = { fileName: 'diary.md', contentBase64: Buffer.from('irrelevant').toString('base64'), conflict: 'keep' }
    const probes = [
      call(root, 'PATCH', `/documents/${privateDocumentId}`, { cookie: bob, body: {} }),
      call(root, 'POST', `/documents/${privateDocumentId}/reindex`, { cookie: bob, body: {} }),
      call(root, 'POST', `/bases/${privateBaseId}/documents`, { cookie: bob, body: nameCollision }),
      call(root, 'POST', `/bases/${privateBaseId}/files-batch`, { cookie: bob, body: { files: [nameCollision], conflict: 'detect' } }),
      call(root, 'POST', '/import', { cookie: bob, body: { baseId: privateBaseId, files: [nameCollision] } }),
    ]
    for (const response of await Promise.all(probes)) {
      expect(response.status).toBe(404)
      expect(JSON.stringify(response.body)).not.toContain('needle private')
    }
    expect((await call(root, 'POST', '/bases', { cookie: alice, body: { name: 'another', group: 'injected' } })).status).toBe(403)
    expect((await call(root, 'PATCH', `/bases/${privateBaseId}`, { cookie: alice, body: { group: 'injected' } })).status).toBe(403)
    expect(service.listGroups()).not.toContain('injected')
    await service.createGroup('existing')
    expect((await call(root, 'PATCH', `/bases/${privateBaseId}`, { cookie: alice, body: { group: 'existing' } })).status).toBe(200)
    expect((await call(root, 'GET', '/groups', { cookie: alice })).body.value).toContain('existing')
    expect((await call(root, 'GET', '/groups', { cookie: carol })).body.value).not.toContain('existing')
    expect((await call(root, 'GET', '/groups', { cookie: bob })).body.value).toContain('existing')
    expect((await service.filterDocumentIds(carolUser, [privateDocumentId])).size).toBe(0)
    expect((await service.filterDocumentIds(aliceUser, [privateDocumentId])).has(privateDocumentId)).toBe(true)

    // Reindex is an administrative route and additionally requires base access:
    // an administrator cannot queue work on a private base they cannot read.
    expect((await call(root, 'POST', `/bases/${privateBaseId}/reindex`, { cookie: bob, body: {} })).status).toBe(404)
    expect((await call(root, 'POST', `/bases/${privateBaseId}/reindex`, { cookie: alice, body: {} })).status).toBe(403)

    // Once the admin explicitly shares the base it becomes a catalog entry for
    // every reader, exactly as it also bypasses the per-document ACL.
    expect((await call(root, 'PATCH', `/bases/${privateBaseId}`, { cookie: bob, body: { config: { shared: true } } })).status).toBe(200)
    const carolBases = await call(root, 'GET', '/bases', { cookie: carol })
    expect((carolBases.body.value as Array<{ id: string }>).map(base => base.id)).toContain(privateBaseId)
    const carolSearch = await call(root, 'POST', '/search', { cookie: carol, body: { query: 'needle', baseId: privateBaseId, topK: 5 } })
    expect(carolSearch.status, JSON.stringify(carolSearch.body)).toBe(200)
    expect((carolSearch.body.value as { hits: unknown[] }).hits.length).toBeGreaterThan(0)
    await service.waitForIdle()

    const listJobs = async () => (await call(root, 'GET', '/imports', { cookie: bob })).body.value
    const pipeline = () => call(root, 'GET', `/pipeline?baseId=${privateBaseId}`, { cookie: bob })
    const started = await call(root, 'POST', `/bases/${privateBaseId}/reindex`, { cookie: bob, body: {} })
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    const { jobId } = started.body.value as { jobId: string }
    expect(jobId).toBeTruthy()
    expect(await listJobs()).toContainEqual(expect.objectContaining({ jobId, baseId: privateBaseId }))
    expect((await pipeline()).body.value).toMatchObject({ reindex: { jobId } })
    expect((await call(root, 'GET', `/pipeline?baseId=${privateBaseId}`, { cookie: carol })).body.value).toMatchObject({ reindex: null })
    await service.waitForIdle()

    // Only private ownership confers editing rights. Publishing the base
    // suspended those rights until the administrator makes it private again.
    expect((await call(root, 'PATCH', `/bases/${privateBaseId}`, { cookie: carol, body: { name: 'not-mine' } })).status).toBe(404)
    expect((await call(root, 'PATCH', `/bases/${privateBaseId}`, { cookie: bob, body: { config: { shared: false } } })).status).toBe(200)
    expect(await listJobs()).not.toContainEqual(expect.objectContaining({ jobId }))
    expect((await pipeline()).status).toBe(404)
    expect((await call(root, 'PATCH', `/bases/${privateBaseId}`, { cookie: alice, body: { config: { shared: true } } })).status).toBe(403)
    expect((await call(root, 'PATCH', `/bases/${privateBaseId}`, { cookie: alice, body: { name: 'alice-renamed' } })).status).toBe(200)
    expect((await call(root, 'DELETE', `/bases/${privateBaseId}`, { cookie: alice })).status).toBe(200)
  }, 30_000)

  it('redacts the embedding model directory from readers and validates model ids', async () => {
    const { root } = await adFixture()
    const alice = await login(root, 'alice', 'alice-pw')
    const reader = await call(root, 'GET', '/embeddings/status', { cookie: alice })
    expect(reader.status).toBe(200)
    expect((reader.body.value as { modelDir?: string }).modelDir).toBeUndefined()
    // The fixture runs without a local model, so the admin value may be absent;
    // the reader must never receive the field when it is populated.
    const invalid = await call(root, 'GET', '/local-model-status?model=../../etc/passwd', { cookie: alice })
    expect(invalid.status).toBe(400)
  }, 30_000)

  it('never redirects an invalid destination to the default library or the root folder', async () => {
    const { service, root } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    const { id: baseId } = await service.createBase({ name: 'targets' })
    const file = { fileName: 'note.md', contentBase64: 'YQ==' }
    const initial = service.getDefaultBaseId()
    for (const invalid of [42, null, false, '', ' ']) {
      for (const [path, body] of [
        ['/import', { files: [file], baseId: invalid }],
        ['/import', { files: [file], baseId, parentDirectoryId: invalid }],
        [`/bases/${baseId}/files-batch`, { files: [file], parentDirectoryId: invalid, conflict: 'replace' }],
        [`/bases/${baseId}/documents`, { ...file, parentDirectoryId: invalid }],
        [`/bases/${baseId}/documents`, { content: 'note', parentDirectoryId: invalid }],
        [`/bases/${baseId}/directories`, { title: 'nested', parentDirectoryId: invalid }],
      ] as const) {
        const reply = await call(root, 'POST', path, { cookie, body })
        expect(reply.status, JSON.stringify(reply.body)).toBe(400)
      }
    }
    expect(service.getDefaultBaseId()).toBe(initial)
    expect(service.listDocuments(baseId)).toEqual([])
  })

  it('rejects invalid upload conflict options before a replace default can apply', async () => {
    const { service, root } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    const { id: baseId } = await service.createBase({ name: 'replace', config: { conflictStrategy: 'replace' } })
    const fileName = 'memo.txt'
    const { id } = await service.addFileDocument({ baseId, fileName, contentBase64: Buffer.from('original').toString('base64') })
    await service.waitForIdle()
    const file = { fileName, contentBase64: Buffer.from('changed').toString('base64') }
    for (const conflict of ['detect ', null, false]) {
      for (const [route, body] of [
        ['/import', { baseId, conflict, files: [file] }],
        [`/bases/${baseId}/files-batch`, { conflict, files: [file] }],
        [`/bases/${baseId}/documents`, { conflict, ...file }],
      ] as const) {
        const result = await call(root, 'POST', route, { cookie, body })
        expect(result.status, JSON.stringify(result.body)).toBe(400)
      }
    }
    expect(service.listDocuments(baseId).map(row => row.id)).toEqual([id])
    expect(service.getDocument(id).rawText).toBe('original')
  })

  it('runs detect and a same-size replacement at the existing quota ceiling', async () => {
    const { service, root } = await adFixture()
    const alice = await login(root, 'alice', 'alice-pw')
    const created = await call(root, 'POST', '/bases', { cookie: alice, body: { name: 'detect-private' } })
    const baseId = (created.body.value as { id: string }).id
    const payload = Buffer.from('detect me').toString('base64')
    service.setUserControls('alice', { storageLimitBytes: 100_000 })
    const first = await call(root, 'POST', `/bases/${baseId}/files-batch`, {
      cookie: alice,
      body: { files: [{ fileName: 'same.txt', contentBase64: payload }] },
    })
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    await service.waitForIdle()
    const used = (await service.usageOverview()).users.find(u => u.userId === 'alice')!.storageBytes
    service.setUserControls('alice', { storageLimitBytes: used })
    const duplicate = await call(root, 'POST', `/bases/${baseId}/files-batch`, {
      cookie: alice, body: { files: [{ fileName: 'alias.txt', contentBase64: payload }] },
    })
    expect(duplicate.status).toBe(200)
    const keep = await call(root, 'POST', `/bases/${baseId}/files-batch`, {
      cookie: alice, body: { conflict: 'keep', files: [{ fileName: 'same.txt', contentBase64: Buffer.from('other').toString('base64') }] },
    })
    expect(keep.status).toBe(200)
    const detect = await call(root, 'POST', `/bases/${baseId}/files-batch`, {
      cookie: alice,
      body: { conflict: 'detect', files: [{ fileName: 'same.txt' }] },
    })
    expect(detect.status, JSON.stringify(detect.body)).toBe(200)
    expect(detect.body.value).toMatchObject({ status: 'conflicts' })
    const same = (text: string, fileName = 'same.txt') => ({ fileName, contentBase64: Buffer.from(text).toString('base64') })
    const sequence = (...files: ReturnType<typeof same>[]) => call(root, 'POST', `/bases/${baseId}/files-batch`, {
      cookie: alice, body: { conflict: 'replace', files },
    })
    // Overwriting the same slot releases the previous charge and hash.
    expect((await sequence(same('version 1'), same('version 2'), same('version 1', 'else.txt'))).status).toBe(413)
    expect((await sequence(same('version 1'), same('version 2'))).status).toBe(200)
    expect(service.getDocument(service.listDocuments(baseId)[0]!.id).rawText).toContain('version 2')
    const replace = await call(root, 'POST', `/bases/${baseId}/files-batch`, {
      cookie: alice, body: { conflict: 'replace', files: [{ fileName: 'same.txt', contentBase64: Buffer.from('replace 1').toString('base64') }] },
    })
    expect(replace.status, JSON.stringify(replace.body)).toBe(200)
    await service.waitForIdle()
    expect(service.getDocument(service.listDocuments(baseId)[0]!.id).rawText).toContain('replace 1')
    service.setUserControls('alice', { storageLimitBytes: 1 })
    const smaller = await call(root, 'POST', `/bases/${baseId}/files-batch`, {
      cookie: alice, body: { conflict: 'replace', files: [{ fileName: 'same.txt', contentBase64: Buffer.from('less').toString('base64') }] },
    })
    expect(smaller.status).toBe(200)
    const estimate = service.estimateUploadGrowth.bind(service)
    const spy = vi.spyOn(service, 'estimateUploadGrowth').mockImplementationOnce(async (...args) => {
      const result = await estimate(...args)
      service.setUserControls('alice', { storageLimitBytes: null })
      return result
    })
    try {
      expect((await sequence(same('larger replacement after quota removal'))).status).toBe(200)
      expect(spy).toHaveBeenCalledOnce()
    } finally { spy.mockRestore() }
  }, 30_000)

  it('credits an earlier shrink without spending a later replacement in advance', async () => {
    const { service, root } = await adFixture()
    const cookie = await login(root, 'alice', 'alice-pw')
    const created = await call(root, 'POST', '/bases', { cookie, body: { name: 'ordered-replacements' } })
    const id = (created.body.value as { id: string }).id
    const file = (fileName: string, text: string) => ({ fileName, contentBase64: Buffer.from(text).toString('base64') })
    const send = (...files: ReturnType<typeof file>[]) => call(root, 'POST', `/bases/${id}/files-batch`, {
      cookie, body: { conflict: 'replace', files },
    })
    service.setUserControls('alice', { storageLimitBytes: 1_000_000 })
    expect((await send(file('big.txt', 'original content '.repeat(1200)))).status).toBe(200)
    await service.waitForIdle()
    const used = (await service.usageOverview()).users.find(u => u.userId === 'alice')!.storageBytes
    service.setUserControls('alice', { storageLimitBytes: used })
    const shrink = file('big.txt', 'tiny replacement'), add = file('new.txt', 'new content')
    expect((await send(add, shrink)).status).toBe(413)
    expect(service.listDocuments(id)).toHaveLength(1)
    expect((await send(shrink, add)).body.value).toMatchObject({ status: 'added' })
    await service.waitForIdle()
    expect(service.listDocuments(id)).toHaveLength(2)
    expect((await service.usageOverview()).users.find(u => u.userId === 'alice')!.storageBytes).toBeLessThan(used)
  })

  it('rejects a batch atomically when the whole batch exceeds the quota', async () => {
    const { service, root } = await adFixture()
    const alice = await login(root, 'alice', 'alice-pw')
    const created = await call(root, 'POST', '/bases', { cookie: alice, body: { name: 'quota-private' } })
    const baseId = (created.body.value as { id: string }).id
    const userId = service.auth.userForToken(tokenFromCookie(alice)!)!.id
    service.setUserControls(userId, { storageLimitBytes: 25_000 })
    const payload = Buffer.alloc(4096, 97).toString('base64')
    const response = await call(root, 'POST', `/bases/${baseId}/files-batch`, {
      cookie: alice,
      body: { files: [{ fileName: 'one.txt', contentBase64: payload }, { fileName: 'two.txt', contentBase64: Buffer.alloc(4096, 98).toString('base64') }] },
    })
    expect(response.status, JSON.stringify(response.body)).toBe(413)
    await service.waitForIdle()
    const docs = await call(root, 'GET', `/bases/${baseId}/documents`, { cookie: alice })
    expect((docs.body.value as unknown[]).length).toBe(0)
  }, 30_000)

  it('ignores endpoint configuration supplied by a reader creating a private base', async () => {
    const { root } = await adFixture()
    const alice = await login(root, 'alice', 'alice-pw')
    const created = await call(root, 'POST', '/bases', {
      cookie: alice,
      body: {
        name: 'reader-config',
        // Would otherwise make search/upload POST to an internal endpoint (or
        // load a model from a local directory) on the reader's behalf.
        config: {
          embeddingProvider: 'openai',
          embeddingBaseUrl: 'http://169.254.169.254/latest',
          embeddingModel: 'exfil',
          rerankBaseUrl: 'http://127.0.0.1:1/v1',
          ovModelDir: '/etc',
        },
      },
    })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const config = (created.body.value as { config?: Record<string, unknown> }).config ?? {}
    expect(config.embeddingProvider).toBeUndefined()
    expect(config.embeddingBaseUrl).toBeUndefined()
    expect(config.embeddingModel).toBeUndefined()
    expect(config.rerankBaseUrl).toBeUndefined()
    expect(config.ovModelDir).toBeUndefined()
    expect(config).toMatchObject({ shared: false, ownerId: 'alice' })
  }, 30_000)

  it('denies sync routes on documents the operator cannot read', async () => {
    const { root, hrId } = await adFixture()
    const dave = await login(root, 'dave', 'dave-pw')
    const rescan = await call(root, 'POST', `/documents/${hrId}/rescan`, { cookie: dave, body: {} })
    expect(rescan.status).toBe(404)
  }, 30_000)

  it('redacts a rescan last-error from readers but not settings on GET and POST', async () => {
    const { service, root, pubId } = await adFixture()
    const store = (service as unknown as { store: Store }).store
    const secret = 'EACCES: permission denied, open /srv/kb/secret/manual'
    const failedRun = {
      runId: 'run-1', startedAt: 1, finishedAt: 2, status: 'failed' as const,
      created: 0, updated: 0, unchanged: 0, deleted: 0, failed: 1, unprocessed: 37, error: secret,
    }
    const pub = store.getDocument(pubId)!
    await store.putDocument({ ...pub, lastDirectorySync: failedRun })
    const alice = await login(root, 'alice', 'alice-pw')
    const bob = await login(root, 'bob', 'bob-pw')

    const reader = await call(root, 'GET', `/documents/${pubId}/rescan`, { cookie: alice })
    expect(reader.status, JSON.stringify(reader.body)).toBe(200)
    const readerValue = reader.body.value as { last?: { error?: string; status?: string; failed?: number } }
    expect(readerValue.last).toMatchObject({ status: 'failed', failed: 0, countsRedacted: true })
    expect(readerValue.last?.error).toBeUndefined()
    expect(readerValue.last).not.toHaveProperty('unprocessed')
    expect(JSON.stringify(reader.body.value)).not.toContain('/srv/kb/secret')

    const admin = await call(root, 'GET', `/documents/${pubId}/rescan`, { cookie: bob })
    expect(admin.status, JSON.stringify(admin.body)).toBe(200)
    expect((admin.body.value as { last?: { error?: string } }).last?.error).toBe(secret)
    expect(admin.body.value).toMatchObject({ last: { unprocessed: 37 } })

    // POST must apply the same redaction. A run id equal to the last run does
    // not start a background scan, making the returned snapshot deterministic.
    const dir = await mkdtemp(join(tmpdir(), 'kb-rescan-redaction-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await mkdir(join(dir, 'manual'))
    const base = await service.createBase({
      name: 'rescan-post',
      config: { smb: { server: 'dc1.kb.example', share: 'Data', prefix: 'Engineering', localRoot: dir, verifyFiles: false } },
    })
    const directory = await service.createDirectory(base.id, 'Manual')
    const current = store.getDocument(directory.id)!
    await store.putDocument({
      ...current,
      sourcePath: join(dir, 'manual'),
      lastDirectorySync: failedRun,
    })
    const dave = await login(root, 'dave', 'dave-pw')
    const readerStart = await call(root, 'POST', `/documents/${directory.id}/rescan`, { cookie: dave, body: { runId: 'run-1' } })
    expect(readerStart.status, JSON.stringify(readerStart.body)).toBe(200)
    const readerStartValue = readerStart.body.value as { last?: { error?: string } }
    expect(readerStartValue.last?.error).toBeUndefined()
    expect(JSON.stringify(readerStart.body.value)).not.toContain('/srv/kb/secret')

    const adminStart = await call(root, 'POST', `/documents/${directory.id}/rescan`, { cookie: bob, body: { runId: 'run-1' } })
    expect(adminStart.status, JSON.stringify(adminStart.body)).toBe(200)
    expect((adminStart.body.value as { last?: { error?: string } }).last?.error).toBe(secret)
    await service.renameBase(base.id, { config: { shared: true } })
    const denied = await call(root, 'POST', `/documents/${directory.id}/rescan`, { cookie: dave, body: { runId: 'run-2' } })
    expect(denied.status).toBe(403)
    expect(service.getDirectoryRescan(directory.id)).toMatchObject({ active: undefined, last: failedRun })
  }, 30_000)

  it('keeps reindex and directory-import job routes kind-separated', async () => {
    const { service, root, engineeringBaseId } = await adFixture()
    type FakeJob = {
      baseId: string
      kind: 'directory' | 'reindex'
      imported: number
      skipped: number
      total: number
      current: string
      errors: Array<{ file: string; error: string }>
      done: boolean
      cancelled: boolean
      startedAt: number
      importedBy?: string
      quota?: { userId: string; limit: number; usedBytes: number }
    }
    const jobs = (service as unknown as { jobs: Map<string, FakeJob> }).jobs
    const reindexJob: FakeJob = {
      baseId: engineeringBaseId, kind: 'reindex', imported: 0, skipped: 0, total: 1,
      current: 'secret.md', errors: [{ file: 'secret.md', error: 'secret path /srv/kb/secret.md' }],
      done: false, cancelled: false, startedAt: 1,
      importedBy: 'dave', quota: { userId: 'dave', limit: 1_000, usedBytes: 0 },
    }
    const directoryJob: FakeJob = {
      baseId: engineeringBaseId, kind: 'directory', imported: 0, skipped: 0, total: 1,
      current: 'secret-dir', errors: [{ file: 'secret-dir', error: 'secret path /srv/kb/secret-dir' }],
      done: false, cancelled: false, startedAt: 2,
      importedBy: 'dave', quota: { userId: 'dave', limit: 1_000, usedBytes: 0 },
    }
    jobs.set('fake-reindex-job', reindexJob)
    jobs.set('fake-directory-job', directoryJob)
    const alice = await login(root, 'alice', 'alice-pw')
    const bob = await login(root, 'bob', 'bob-pw')
    const dave = await login(root, 'dave', 'dave-pw')

    jobs.set('deleted-base-job', { ...directoryJob, baseId: 'deleted-private-base', done: true })
    const summaries = await call(root, 'GET', '/imports', { cookie: bob })
    expect(summaries.status).toBe(200)
    expect(JSON.stringify(summaries.body.value)).not.toContain('deleted-base-job')

    // A job id from the other map is not addressable through this route.
    for (const path of ['/reindex/fake-directory-job', '/import-directory/fake-reindex-job', '/reindex/missing', '/import-directory/missing']) {
      expect(await call(root, 'GET', path, { cookie: bob })).toMatchObject({ status: 404, body: { error: { code: 'not_found' } } })
    }
    expect(await call(root, 'GET', '/reindex/missing/extra', { cookie: bob })).toMatchObject({
      status: 404, body: { error: { code: 'not-found' } },
    })

    // Settings sees the full record (including attribution when present).
    const adminReindex = await call(root, 'GET', '/reindex/fake-reindex-job', { cookie: bob })
    expect(adminReindex.status, JSON.stringify(adminReindex.body)).toBe(200)
    expect((adminReindex.body.value as { importedBy?: string }).importedBy).toBe('dave')

    // A reader of the same base gets progress without importer attribution.
    const readerReindex = await call(root, 'GET', '/reindex/fake-reindex-job', { cookie: alice })
    expect(readerReindex.status, JSON.stringify(readerReindex.body)).toBe(200)
    const readerValue = readerReindex.body.value as { importedBy?: string; quota?: unknown; current?: string; errors?: unknown[] }
    expect(readerValue.importedBy).toBeUndefined()
    expect(readerValue.quota).toBeUndefined()
    expect(readerValue.current).toBe('')
    expect(readerValue).toMatchObject({ imported: 0, skipped: 0, total: 0 })
    expect(readerValue.errors).toEqual([])
    for (const [route, jobId, job] of [
      ['reindex', 'fake-reindex-job', reindexJob], ['import-directory', 'fake-directory-job', directoryJob],
    ] as const) {
      Object.assign(job, { done: true, cancelCleanupPending: true })
      const status = await call(root, 'GET', `/${route}/${jobId}`, { cookie: alice })
      const summary = await call(root, 'GET', '/imports', { cookie: alice })
      const outcome = { done: true, cancelCleanupPending: true, partial: true, countsRedacted: true, total: 0, current: '' }
      expect(status.body.value).toMatchObject({ ...outcome, errors: [] })
      expect(summary.body.value).toContainEqual(expect.objectContaining({ ...outcome, jobId, errors: 0 }))
      expect(JSON.stringify(summary.body.value)).not.toContain('secret')
      Object.assign(job, { done: false, cancelCleanupPending: false })
    }

    // A cancel call through the wrong route must not touch the other kind.
    expect((await call(root, 'POST', '/import-directory/fake-reindex-job/cancel', { cookie: dave })).status).toBe(200)
    expect(reindexJob.cancelled).toBe(false)
    expect((await call(root, 'POST', '/reindex/fake-directory-job/cancel', { cookie: bob })).status).toBe(200)
    expect(directoryJob.cancelled).toBe(false)

    // The matching cancel routes still work.
    expect((await call(root, 'POST', '/import-directory/fake-directory-job/cancel', { cookie: dave })).status).toBe(200)
    expect(directoryJob.cancelled).toBe(true)
    expect((await call(root, 'POST', '/reindex/fake-reindex-job/cancel', { cookie: bob })).status).toBe(200)
    expect(reindexJob.cancelled).toBe(true)
  }, 30_000)

  it('records each admitted sign-in outcome once for administrators only', async () => {
    const { root, service } = await adFixture()
    const bob = await login(root, 'bob', 'bob-pw')
    const alice = await login(root, 'alice', 'alice-pw')
    service.setUserControls('dave', { disabled: true })
    await expect(service.login('dave', 'dave-pw')).rejects.toMatchObject({ code: 'account_disabled' })
    const groups = vi.spyOn(service.auth.backend!, 'groups').mockRejectedValueOnce(new Error('private directory detail'))
    try {
      await expect(service.login('alice', 'alice-pw')).rejects.toMatchObject({ code: 'auth_unavailable' })
    } finally { groups.mockRestore() }
    const events = await call(root, 'GET', '/admin/auth-events', { cookie: bob })
    expect((events.body.value as Array<{ ok: boolean }>).filter(row => !row.ok)).toEqual(expect.arrayContaining([
      expect.objectContaining({ userId: 'dave', detail: 'account_disabled' }),
      expect.objectContaining({ userId: 'alice', detail: 'auth_unavailable' }),
    ]))
    expect((events.body.value as Array<{ ok: boolean }>).filter(row => !row.ok)).toHaveLength(2)
    expect(JSON.stringify(events.body.value)).not.toContain('private directory detail')
    expect(events.status).toBe(200)
    const items = (events.body.value as Array<{ userId: string; ok: boolean }>)
    expect(items.some(item => item.userId === 'bob' && item.ok)).toBe(true)
    const denied = await call(root, 'GET', '/admin/auth-events', { cookie: alice })
    expect(denied.status).toBe(403)
  }, 30_000)

  it('rejects an unbounded chunk page', async () => {
    const { root, pubId } = await adFixture()
    const alice = await login(root, 'alice', 'alice-pw')
    const response = await call(root, 'GET', `/documents/${pubId}/chunks?limit=999999`, { cookie: alice })
    expect(response.status).toBe(400)
  }, 30_000)

  it('restricts first-run setup to administrators', async () => {
    const { root } = await adFixture()
    const alice = await login(root, 'alice', 'alice-pw')
    const bob = await login(root, 'bob', 'bob-pw')
    expect((await call(root, 'GET', '/setup-status', { cookie: alice })).body.value).toMatchObject({ canStart: false })
    expect((await call(root, 'GET', '/setup-status', { cookie: bob })).body.value).toMatchObject({ canStart: true })
    const response = await call(root, 'POST', '/setup-ensure', { cookie: alice })
    expect(response.status).toBe(403)
  }, 30_000)

  it('requires settings for model endpoints on private or loopback addresses', async () => {
    const { root } = await adFixture()
    const erin = await login(root, 'erin', 'erin-pw')
    const privateUrl = await call(root, 'POST', '/probe-embedding-dimensions', {
      cookie: erin,
      body: { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', model: 'probe' },
    })
    expect(privateUrl.status).toBe(403)
    expect((privateUrl.body.error as { message: string }).message).toMatch(/settings permission/)
    const mapped = await call(root, 'POST', '/probe-embedding-dimensions', {
      cookie: erin,
      body: { provider: 'openai-compatible', baseUrl: 'http://[::ffff:127.0.0.1]:9/v1', model: 'probe' },
    })
    expect(mapped.status).toBe(403)
    const cgnat = await call(root, 'POST', '/probe-embedding-dimensions', {
      cookie: erin,
      body: { provider: 'openai-compatible', baseUrl: 'http://100.64.0.1:9/v1', model: 'probe' },
    })
    expect(cgnat.status).toBe(403)
    const fileUrl = await call(root, 'POST', '/probe-embedding-dimensions', {
      cookie: erin,
      body: { provider: 'openai-compatible', baseUrl: 'file:///etc/passwd', model: 'probe' },
    })
    expect(fileUrl.status).toBe(400)
  })

  it('refuses to disable the built-in local administrator', async () => {
    const { service } = await adFixture()
    expect(() => service.setUserControls('local-admin', { disabled: true })).toThrow(/built-in local administrator/i)
  })

  it('hides a default base the reader cannot access', async () => {
    const { root, hrBaseId } = await adFixture()
    const bob = await login(root, 'bob', 'bob-pw')
    const alice = await login(root, 'alice', 'alice-pw')
    const set = await call(root, 'PUT', '/default-base', { cookie: bob, body: { baseId: hrBaseId } })
    expect(set.status).toBe(200)
    const visible = await call(root, 'GET', '/default-base', { cookie: alice })
    expect(visible.body.value).toEqual({ baseId: null, base: null })
    const admin = await call(root, 'GET', '/default-base', { cookie: bob })
    expect((admin.body.value as { baseId?: string }).baseId).toBe(hrBaseId)
  }, 30_000)

  it('does not let a models operator switch the document processor', async () => {
    const { root } = await adFixture()
    const erin = await login(root, 'erin', 'erin-pw')
    for (const path of ['processors/managed/use', 'processors/managed/plan', 'processors/managed/python',
      'processors/managed/prepare', 'processors/managed/start', 'local-models/migrate', 'local-models/cache-directory']) {
      const used = await call(root, 'POST', '/' + path, { cookie: erin, body: {} })
      expect(used.status, path).toBe(403)
    }
  }, 30_000)

  it('never dispatches managed preflight through malformed route segments', async () => {
    const { root, service } = await adFixture()
    const erin = await login(root, 'erin', 'erin-pw')
    const preflight = vi.spyOn(service.mineruDeployment, 'preflight').mockRejectedValue(new Error('unexpected preflight'))
    for (const path of ['/processors%2Fmanaged/plan', '/processors/managed%2Fplan']) {
      const result = await call(root, 'POST', path, { cookie: erin, body: { root: 'fixture' } })
      expect([400, 403, 404]).toContain(result.status)
    }
    expect(preflight).not.toHaveBeenCalled()
  })

  it('lets a sync operator cancel a directory import', async () => {
    const { root } = await adFixture()
    const dave = await login(root, 'dave', 'dave-pw')
    const cancelled = await call(root, 'POST', '/import-directory/unknown-job/cancel', { cookie: dave, body: {} })
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200)
    expect(cancelled.body.value).toEqual({ cancelled: true })
  }, 30_000)

  it('rejects malformed repair scope before planning any work and accepts explicit full rebuilds', async () => {
    const { root, service, engineeringBaseId } = await adFixture()
    const cookie = await login(root, 'bob', 'bob-pw')
    const start = vi.spyOn(service, 'startReindexBase').mockResolvedValue({ jobId: 'fixture', total: 1, documentTotal: 1 })
    const submit = (body: object) => call(root, 'POST', `/bases/${engineeringBaseId}/reindex`, { cookie, body })
    for (const damagedOnly of ['true', 1, null, {}]) expect((await submit({ damagedOnly })).status).toBe(400)
    expect((await submit([])).status).toBe(400)
    expect(start).not.toHaveBeenCalled()
    for (const body of [{}, { damagedOnly: false }, { damagedOnly: true }]) {
      expect((await submit(body)).status).toBe(200)
      expect(start).toHaveBeenLastCalledWith(engineeringBaseId, { damagedOnly: body.damagedOnly === true, requestedBy: 'bob' })
    }
  })

  it('reports reindex completion to the signed-in initiator on an unowned base', async () => {
    const { root, engineeringBaseId } = await adFixture()
    const bob = await login(root, 'bob', 'bob-pw')
    const alice = await login(root, 'alice', 'alice-pw')
    const job = await call(root, 'POST', `/bases/${engineeringBaseId}/reindex`, { cookie: bob, body: { damagedOnly: true } })
    expect(job.status).toBe(200)
    await vi.waitFor(async () => {
      const result = await call(root, 'GET', '/notifications', { cookie: bob })
      expect(result.body.value).toContainEqual(expect.objectContaining({ kind: 'reindex', title: expect.stringMatching(/^Reindex finished/) }))
    })
    expect((await call(root, 'GET', '/notifications', { cookie: alice })).body.value).toEqual([])
  })

  it('lets a reader mark their own notification read', async () => {
    const { service, root } = await adFixture()
    const alice = await login(root, 'alice', 'alice-pw')
    service.notify('alice', 'import', 'Import finished', 'done')
    const list = await call(root, 'GET', '/notifications', { cookie: alice })
    expect(list.status).toBe(200)
    const items = list.body.value as Array<{ id: string }>
    expect(items.length).toBeGreaterThan(0)
    const read = await call(root, 'POST', `/notifications/${items[0]!.id}/read`, { cookie: alice, body: {} })
    expect(read.status, JSON.stringify(read.body)).toBe(200)
  }, 30_000)

  it('treats a repeated unchanged single-file import-path as a successful no-op', async () => {
    const { service, root, engineeringBaseId } = await adFixture()
    const dir = await mkdtemp(join(tmpdir(), 'kb-unchanged-import-path-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const file = join(dir, 'unchanged.md')
    await writeFile(file, '# unchanged\n\nthe same bytes')
    const bob = await login(root, 'bob', 'bob-pw')
    const importPath = () => call(root, 'POST', `/bases/${engineeringBaseId}/import-path`, {
      cookie: bob,
      body: { path: file },
    })
    const first = await importPath()
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    expect((first.body.value as { kind: string; imported: number }).imported).toBe(1)
    // The same source path and stat means there is nothing to import; this used
    // to fall through to the duplicate-content guard and surface as a 500.
    const second = await importPath()
    expect(second.status, JSON.stringify(second.body)).toBe(200)
    expect((second.body.value as { kind: string; imported: number }).imported).toBe(0)
    expect(service.listDocuments(engineeringBaseId).filter(document => document.fileName === 'unchanged.md')).toHaveLength(1)
  }, 30_000)

  it('redacts absolute paths from reader directory-sync errors', async () => {
    const { service, root, engineeringBaseId } = await adFixture()
    const store = (service as unknown as { store: Store }).store
    const tracked = await service.createDirectory(engineeringBaseId, 'tracked-private-tree')
    const current = store.getDocument(tracked.id)!
    await store.putDocument({
      ...current,
      lastDirectorySync: {
        runId: 'run-secret-path',
        startedAt: Date.now() - 1_000,
        finishedAt: Date.now(),
        status: 'failed',
        created: 0,
        updated: 0,
        unchanged: 0,
        deleted: 0,
        failed: 1,
        error: 'cannot read directory /srv/kb/private-tree: EACCES',
      },
    })
    const alice = await login(root, 'alice', 'alice-pw')
    const list = await call(root, 'GET', `/bases/${engineeringBaseId}/documents`, { cookie: alice })
    expect(list.status, JSON.stringify(list.body)).toBe(200)
    const listText = JSON.stringify(list.body)
    expect(listText).not.toContain('/srv/kb/private-tree')
    expect(listText).not.toContain('cannot read directory')
    const listed = (list.body.value as Array<{ id: string; lastDirectorySync?: { error?: string } }>)
      .find(document => document.id === tracked.id)
    expect(listed?.lastDirectorySync?.error).toBeUndefined()
    // The counts survive so a reader can still see that a sync failed.
    expect((listed?.lastDirectorySync as { status?: string } | undefined)?.status).toBe('failed')

    const detail = await call(root, 'GET', `/documents/${tracked.id}`, { cookie: alice })
    expect(detail.status, JSON.stringify(detail.body)).toBe(200)
    expect(JSON.stringify(detail.body)).not.toContain('/srv/kb/private-tree')
    expect((detail.body.value as { lastDirectorySync?: { error?: string } }).lastDirectorySync?.error).toBeUndefined()

    // A settings administrator keeps the diagnostic needed to fix the source.
    const bob = await login(root, 'bob', 'bob-pw')
    const admin = await call(root, 'GET', `/documents/${tracked.id}`, { cookie: bob })
    expect(admin.status).toBe(200)
    expect((admin.body.value as { lastDirectorySync?: { error?: string } }).lastDirectorySync?.error)
      .toContain('/srv/kb/private-tree')
  }, 30_000)

  it('validates scalar search options before executing a public query', async () => {
    const { root } = await adFixture()
    const cookie = await login(root, 'alice', 'alice-pw')
    for (const fields of [{ mode: 'fuzzy' }, { topK: 1.5 }, { mmr: 0 }, { threshold: '0.4' },
      { filter: { titleIncludes: 42 } }, { filter: { sourceTypes: ['other'] } }, { filter: { updatedAfter: 'yesterday' } },
      { filter: { updatedBefore: null } }]) {
      expect((await call(root, 'POST', '/search', { cookie, body: { query: 'fixture', ...fields } })).status).toBe(400)
    }
    expect((await call(root, 'POST', '/search', { cookie, body: { query: 'fixture', mode: 'lexical', topK: 51,
      threshold: 0, mmr: false, filter: { titleIncludes: '', sourceTypes: ['text'], updatedAfter: 0 } } })).status).toBe(200)
  })

  it('keeps authenticated responses private and reserves diagnostic details for operators', async () => {
    const { service, root } = await adFixture()
    const detail = 'Fixture model unavailable at /private/model-cache'
    vi.spyOn(service, 'getLocalModelStatus').mockResolvedValue({ model: 'fixture', status: 'error', message: detail, progress: 0 })
    vi.spyOn(service, 'setupStatus').mockResolvedValue({ ready: false, steps: [{ id: 'ocr', label: 'OCR', state: 'error', progress: 0, detail }] })
    const alice = await login(root, 'alice', 'alice-pw'), bob = await login(root, 'bob', 'bob-pw')
    for (const path of ['/setup-status', '/local-model-status']) {
      const reader = await call(root, 'GET', path, { cookie: alice })
      expect(reader.status).toBe(200)
      expect(reader.headers.get('cache-control')).toBe('private, no-store')
      expect(JSON.stringify(reader.body)).not.toContain(detail)
      expect(JSON.stringify((await call(root, 'GET', path, { cookie: bob })).body)).toContain(detail)
    }
    const error = await call(root, 'GET', '/config')
    expect(error.headers.get('cache-control')).toBe('private, no-store')
  })

  it('redacts base config secrets from an owner rename while admins keep them', async () => {
    const { service, root } = await adFixture()
    // A private base carries server-side configuration. Create it directly so
    // the fixture can store real provider/webhook/SMB/Graph secrets; the HTTP
    // create route intentionally discards reader-supplied config.
    const owned = await service.createBase({
      name: 'alice-secret-config',
      config: {
        ownerId: 'alice',
        shared: false,
        embeddingApiKey: 'sk-embed-secret',
        rerankApiKey: 'sk-rerank-secret',
        notificationWebhookUrl: 'https://hooks.example/secret',
        smb: { server: 'dc1.kb.example', share: 'Data', prefix: 'Engineering', localRoot: '/srv/secret-root' },
        sharepoint: { target: 'https://contoso.sharepoint.com/sites/secret', driveId: 'drive-secret', deltaToken: 'delta-secret' },
      } as never,
    })
    const alice = await login(root, 'alice', 'alice-pw')
    const renamed = await call(root, 'PATCH', `/bases/${owned.id}`, { cookie: alice, body: { name: 'alice-renamed' } })
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200)
    const config = (renamed.body.value as {
      config?: {
        embeddingApiKey?: string
        rerankApiKey?: string
        notificationWebhookUrl?: string
        smb?: { localRoot?: string }
        sharepoint?: { deltaToken?: string }
      }
    }).config
    // The non-settings owner gets the redacted shape: blank credentials and no
    // webhook, SMB local root or Graph delta token. Raw bytes are checked too so
    // a nested field added later cannot silently leak through.
    expect(config?.embeddingApiKey).toBe('')
    expect(config?.rerankApiKey).toBe('')
    expect(config?.notificationWebhookUrl).toBe('')
    expect(config?.smb?.localRoot).toBeUndefined()
    expect(config?.sharepoint).toBeUndefined()
    const bodyText = JSON.stringify(renamed.body)
    for (const secret of ['sk-embed-secret', 'sk-rerank-secret', 'https://hooks.example/secret', '/srv/secret-root', 'delta-secret', 'drive-secret', 'contoso.sharepoint.com']) {
      expect(bodyText).not.toContain(secret)
    }

    // A settings administrator still receives the real values it needs to
    // maintain the base; redaction targets readers, not administration.
    const bob = await login(root, 'bob', 'bob-pw')
    const adminRename = await call(root, 'PATCH', `/bases/${owned.id}`, { cookie: bob, body: { name: 'admin-renamed' } })
    expect(adminRename.status, JSON.stringify(adminRename.body)).toBe(200)
    expect((adminRename.body.value as { config?: { embeddingApiKey?: string } }).config?.embeddingApiKey)
      .toBe('sk-embed-secret')
    expect(JSON.stringify(adminRename.body)).not.toContain('delta-secret')
    const source = await service.createBase({ name: 'bob-drive', config: {
      ownerId: 'bob', shared: false, sharepoint: owned.config!.sharepoint,
    } })
    const restored = await call(root, 'POST', `/bases/${source.id}/restore`, { cookie: bob, body: { name: 'restored drive' } })
    expect(restored.status, JSON.stringify(restored.body)).toBe(200)
    expect(restored.body.value).toMatchObject({ config: { sharepoint: { driveId: 'drive-secret' } } })
    expect(JSON.stringify(restored.body)).not.toContain('delta-secret')
  }, 30_000)

  it('distinguishes the reduced reader settings from administrator configuration', async () => {
    const { service, root } = await adFixture()
    await service.setConfig({ rerankCandidates: 25, localEmbeddingDevice: 'cpu' })
    const reader = await login(root, 'alice', 'alice-pw')
    const { body } = await call(root, 'GET', '/config', { cookie: reader })
    expect(body.value).toMatchObject({ embeddingApiKey: '', rerankApiKey: '', localEmbeddingDevice: 'cpu', rerankCandidates: 25 })
    for (const key of ['sharepointClientId', 'sharepointClientSecret', 'imageCaptionApiKey', 'mineruApiKey', 'ocrInstallDir']) {
      expect(body.value).not.toHaveProperty(key)
    }
    const admin = await login(root, 'bob', 'bob-pw')
    expect((await call(root, 'GET', '/config', { cookie: admin })).body.value).toHaveProperty('sharepointClientId')
  })

  it('keeps private reader bases out of the profile upload default', async () => {
    const { service, root } = await adFixture()
    await service.setDefaultBase(undefined)
    const alice = await login(root, 'alice', 'alice-pw')
    const created = await call(root, 'POST', '/bases', { cookie: alice, body: { name: 'private' } })
    expect(created.status).toBe(200)
    const privateId = (created.body.value as { id: string }).id
    expect(service.getDefaultBaseId()).toBeUndefined()
    const bob = await login(root, 'bob', 'bob-pw')
    expect((await call(root, 'PUT', '/default-base', { cookie: bob, body: { baseId: privateId } })).status).toBe(404)
    const resolved = await call(root, 'POST', '/default-base/ensure', { cookie: bob, body: {} })
    expect(resolved.status).toBe(200)
    expect(service.getDefaultBaseId()).not.toBe(privateId)
    const uploaded = await call(root, 'POST', '/import', { cookie: bob, body: { files: [{ fileName: 'drop.md', contentBase64: 'YWJj' }] } })
    expect(uploaded.status).toBe(200)
    await service.waitForIdle()
    expect(service.listDocuments(privateId)).toHaveLength(0)
  })

  it('refuses graph-backed base creation for readers', async () => {
    const { service, root } = await adFixture()
    // Configure Graph so the reader would otherwise reach `resolveSharePoint`.
    const resolved = (service as unknown as { baseConfig: Config }).baseConfig
    resolved.sharepointTenantId = 'tenant'
    resolved.sharepointClientId = 'client'
    resolved.sharepointClientSecret = 'secret'
    const alice = await login(root, 'alice', 'alice-pw')
    const created = await call(root, 'POST', '/bases', {
      cookie: alice,
      body: { name: 'graph-by-reader', sharepoint: { target: 'https://contoso.sharepoint.com/sites/HR' } },
    })
    expect(created.status).toBe(403)
    expect(created.body.error?.code).toBe('forbidden')
  }, 30_000)
})

describe('trusted-local mutation CSRF boundary', () => {
  it('rejects a rebinding Host with a matching Origin on reads, while loopback works', async () => {
    const service = await mountService({ authMode: 'none' })
    const root = await startServer(service)

    // DNS rebinding: the attacker's name resolves to 127.0.0.1, so the browser
    // sends a matching Origin but Host is not loopback. Origin == Host must not
    // be enough, and reads must be guarded too.
    const rebinding = await rawCall(root, '/bases', {
      host: 'attacker.example',
      origin: 'http://attacker.example',
    })
    expect(rebinding.status).toBe(403)
    expect(JSON.parse(rebinding.body)).toMatchObject({ ok: false, error: { code: 'forbidden' } })

    // The normal loopback page keeps working, including a mutation with the
    // panel header and a matching loopback Origin.
    const read = await call(root, 'GET', '/bases')
    expect(read.status).toBe(200)
    const origin = new URL(root).origin
    const mutation = await fetch(`${root}/bases`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1', origin },
      body: JSON.stringify({ name: 'loopback' }),
    })
    expect(mutation.status, JSON.stringify(await mutation.clone().json())).toBe(200)
  }, 30_000)

  it('accepts an operator-listed proxy Host and still rejects unlisted names', async () => {
    // A same-host reverse proxy that preserves its external Host cannot present
    // a loopback Host. The operator lists that exact host[:port]; the peer is
    // still loopback, and any name not listed stays subject to rebinding 403.
    vi.stubEnv('DSH_KNOWLEDGE_TRUSTED_HOSTS', ' kb.example.test:8443 ,[::1]:9443, ')
    const service = await mountService({ authMode: 'none' })
    const root = await startServer(service)

    const listed = await rawCall(root, '/bases', { host: 'kb.example.test:8443' })
    expect(listed.status, listed.body).toBe(200)
    const listedIpv6 = await rawCall(root, '/bases', { host: '[::1]:9443' })
    expect(listedIpv6.status, listedIpv6.body).toBe(200)

    const unlisted = await rawCall(root, '/bases', { host: 'evil.example.test:8443' })
    expect(unlisted.status).toBe(403)
    expect(JSON.parse(unlisted.body)).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    // A listed hostname without its configured port is a different Host value.
    const wrongPort = await rawCall(root, '/bases', { host: 'kb.example.test' })
    expect(wrongPort.status).toBe(403)
  }, 30_000)

  it('rejects cross-origin state changes and accepts the same-origin panel header', async () => {
    const service = await mountService({ authMode: 'none' })
    const root = await startServer(service)
    const origin = new URL(root).origin
    const before = service.listBases().length

    // The reported exploit: a cross-origin POST with no body, which readJson
    // treats as {}. Without the panel header it must not reach the route.
    const noBody = await fetch(`${root}/bases`, { method: 'POST' })
    expect(noBody.status).toBe(403)
    expect(await noBody.json()).toMatchObject({ ok: false, error: { code: 'forbidden' } })

    const crossSite = await fetch(`${root}/bases`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1', 'sec-fetch-site': 'cross-site' },
      body: JSON.stringify({ name: 'csrf' }),
    })
    expect(crossSite.status).toBe(403)

    const crossOrigin = await fetch(`${root}/bases`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1', origin: 'https://attacker.example' },
      body: JSON.stringify({ name: 'csrf' }),
    })
    expect(crossOrigin.status).toBe(403)
    expect(service.listBases()).toHaveLength(before)

    const accepted = await fetch(`${root}/bases`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1', origin, 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ name: 'panel' }),
    })
    expect(accepted.status, JSON.stringify(await accepted.clone().json())).toBe(200)
    expect(service.listBases()).toHaveLength(before + 1)
  }, 30_000)
})

// Optional end-to-end check against an isolated disposable LAB.INVALID DC.
// The test account belongs to a nested reader group and only alice has SMB
// rights. No domain is contacted by a regular unit-test run.
if (process.env.DSH_KB_AD_TEST_PASSWORD) {
  it('enforces real Kerberos, nested LDAP groups and signed encrypted SMB reads over HTTP', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-ad-lab-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const groupPolicyFile = join(dir, 'policy.json')
    const adConfigPath = join(dir, 'ad.json')
    await writeFile(groupPolicyFile, JSON.stringify({ read: ['KB-Readers'], settings: ['KB-Editors'] }))
    await writeFile(adConfigPath, JSON.stringify({
      realm: 'LAB.INVALID', domainController: 'dc1.lab.invalid', groupPolicyFile, sessionMinutes: 10,
      workerPath: join(process.cwd(), 'src/runtime/ad/check_access.py'),
    }))
    const service = await mountService({ authMode: 'ad', adBackend: 'samba', adConfigPath })
    const base = await service.createBase({ name: 'Facts', config: { smb: {
      server: 'dc1.lab.invalid', share: 'Data', prefix: 'Facts', localRoot: '/srv/facts', verifyFiles: true,
    } } })
    const bytes = Buffer.from('Known content')
    const file = await service.addFileDocument({ baseId: base.id, fileName: 'hello.md', contentBase64: bytes.toString('base64') })
    await service.waitForIdle()
    await bindSource(service, file.id, '/srv/facts/hello.md', bytes)
    const root = await startServer(service)
    for (const account of ['alice', 'bob']) {
      const cookie = await login(root, account, process.env.DSH_KB_AD_TEST_PASSWORD!)
      const permitted = account === 'alice'
      const status = await call(root, 'GET', '/auth/status', { cookie })
      expect(status.body.value).toMatchObject({ signedIn: true, canConfigure: permitted, user: { id: expect.stringMatching(/^ad-[a-f0-9]{64}$/) } })
      const session = service.requirePermission({ headers: { cookie } }, 'read')
      expect(session.directory?.userSid).toMatch(/^S-1-5-21-/)
      expect(session.directory?.groupSids.length).toBeGreaterThan(0)
      expect(JSON.stringify(status.body.value)).not.toContain(session.directory!.userSid)
      expect((await call(root, 'GET', '/processing', { cookie })).status).toBe(permitted ? 200 : 403)
      expect((await call(root, 'GET', '/bases', { cookie })).body.value).toHaveLength(permitted ? 1 : 0)
      expect((await call(root, 'GET', '/documents/' + file.id + '/raw', { cookie })).status).toBe(permitted ? 200 : 404)
      const response = await call(root, 'POST', '/search', { cookie, body: { query: 'Known content' } })
      expect(response.status).toBe(200)
      expect((response.body.value as { hits: unknown[] }).hits).toHaveLength(permitted ? 1 : 0)
      await call(root, 'POST', '/auth/logout', { cookie })
      expect((await call(root, 'GET', '/bases', { cookie })).status).toBe(401)
    }
  }, 60_000)
}
