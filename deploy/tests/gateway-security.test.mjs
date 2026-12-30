import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { request as https } from 'node:https'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gatewayAccess } from '../access.mjs'
import { clientAddressResolver, startGateway } from '../web.mjs'
import { listen } from '../net.mjs'
import { certificate } from './certificate.mjs'

function mockRes() {
  const headers = {}
  let status = 0
  let body = ''
  return {
    setHeader(k, v) { headers[k.toLowerCase()] = v },
    writeHead(code, h = {}) {
      status = code
      for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v
      return this
    },
    end(chunk = '') { body += String(chunk); return this },
    get status() { return status },
    get headers() { return headers },
    get body() { return body },
  }
}

test('B1: gatewayAccess revokes all duplicate __Host-kb-workspace cookies in forget() and fails closed on duplicates', () => {
  const signal = new AbortController().signal
  const user = { id: 'alice', name: 'Alice' }
  const readers = new Map([['r'.repeat(43), { signal }]])
  const service = {
    authMode: 'local',
    requirePermission: () => user,
    auth: {
      requestSignal: () => signal,
      requestExpiry: () => Date.now() + 60_000,
      sessionActive: () => true,
      chatReaders: readers,
    },
  }
  const access = gatewayAccess(service, 'https://kb.example')

  // Mint one workspace cookie.
  const mintRes = mockRes()
  access({
    method: 'POST',
    headers: { origin: 'https://kb.example', 'x-dsh-knowledge-management': '1' },
  }, mintRes)
  assert.equal(mintRes.status, 200)
  const validCookie = mintRes.headers['set-cookie'].split(';')[0]

  // Duplicate workspace cookies must be rejected on GET and POST.
  const dupGet = mockRes()
  access({ method: 'GET', headers: { cookie: `__Host-kb-workspace=bad; ${validCookie}` } }, dupGet)
  assert.equal(dupGet.status, 401)

  // Duplicate chat-reader cookies must fail x-kb-check-reader.
  const dupReader = mockRes()
  access({
    method: 'GET',
    headers: {
      cookie: `${validCookie}; dsh_kb_chat_reader=${'r'.repeat(43)}; dsh_kb_chat_reader=${'x'.repeat(43)}`,
      'x-kb-check-reader': '1',
    },
  }, dupReader)
  assert.equal(dupReader.status, 401)

  // Leading malformed workspace cookie must NOT prevent forget() from revoking the valid second cookie.
  access.forget({ headers: { cookie: `__Host-kb-workspace=x; ${validCookie}` } })
  const afterForget = mockRes()
  access({ method: 'GET', headers: { cookie: validCookie } }, afterForget)
  assert.equal(afterForget.status, 401)
})

test('gateway only trusts contiguous configured hops and normalizes address forms', () => {
  const req = (xff) => ({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { 'x-forwarded-for': xff } })
  assert.equal(clientAddressResolver()(req('192.0.2.1')), '127.0.0.1')
  const resolve = clientAddressResolver(['127.0.0.1', '2001:0db8::2'])
  assert.equal(resolve(req('192.0.2.40, ::ffff:c000:201, 2001:db8::2')), '192.0.2.1')
  assert.equal(resolve(req('2001:0db8::123')), '2001:db8::123')
  for (const value of [undefined, '192.0.2.10, bad', '192.0.2.10, , 2001:db8::2', '2001:db8::2']) {
    assert.equal(resolve(req(value)), '127.0.0.1')
  }
  for (const invalid of ['127.0.0.1', ['*'], ['127.0.0.0/8'], ['localhost'], [null]]) {
    assert.throws(() => clientAddressResolver(invalid), /trustedProxies/)
  }
})

test('B1/B2/B4: startGateway rejects duplicate security cookies, non-canonical auth paths, and rate-limits per-IP login floods', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-gw-sec-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const tls = await certificate(dir, 'gw')
  let loginHits = 0
  let forwarded, receivedHeaders
  const kbServer = createServer((req, res) => {
    if (req.url === '/knowledge/auth/login') {
      loginHits += 1
      forwarded = req.headers['x-forwarded-for']
      receivedHeaders = req.headers
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"ok":false}')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
  })
  t.after(await listen(kbServer, '127.0.0.1', 0))
  const kbUrl = `http://127.0.0.1:${kbServer.address().port}`
  const chatServer = createServer((_req, res) => res.writeHead(200).end('chat'))
  t.after(await listen(chatServer, '127.0.0.1', 0))
  const chatUrl = `http://127.0.0.1:${chatServer.address().port}`

  const web = await startGateway({
    host: '127.0.0.1',
    port: 0,
    publicOrigin: 'https://kb.example',
    trustedProxies: ['127.0.0.1', '192.0.2.10'],
    knowledge: kbUrl,
    workspaces: { alice: chatUrl },
    tls: { certFile: tls.certFile, keyFile: tls.keyFile },
  })
  t.after(() => web.close())

  const send = (method, path, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = https(
        {
          hostname: '127.0.0.1',
          port: web.port,
          path,
          method,
          rejectUnauthorized: false,
          headers: { host: 'kb.example', ...headers },
        },
        (res) => {
          let body = ''
          res.on('data', (c) => (body += c))
          res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }))
        },
      )
      req.on('error', reject)
      req.end()
    })

  assert.equal((await send('GET', '/healthz', { host: 'other.example' })).status, 403)
  assert.equal((await send('GET', '/healthz', { origin: 'https://other.example' })).status, 403)
  const health = await send('GET', '/healthz')
  assert.equal(health.status, 503) // The fixture has no ready index version.
  assert.match(health.headers['strict-transport-security'], /max-age=/)

  // B2: Percent-encoded, trailing-slash, and fragment auth routes are rejected at the gateway (403).
  assert.equal((await send('POST', '/knowledge/%61uth/login', { origin: 'https://kb.example' })).status, 403)
  assert.equal((await send('POST', '/knowledge/auth/login/', { origin: 'https://kb.example' })).status, 403)
  assert.equal((await send('POST', '/knowledge/auth/log%69n')).status, 403)
  assert.equal((await send('POST', '/knowledge/auth/login#x', { origin: 'https://kb.example' })).status, 403)

  // B1: Duplicate security cookies are rejected at the gateway (403).
  assert.equal(
    (await send('GET', '/knowledge/config', { cookie: 'dsh_kb_session=a; dsh_kb_session=b' })).status,
    403,
  )
  assert.equal(
    (await send('POST', '/api/session/prompt', {
      cookie: `__Host-kb-workspace=${'a'.repeat(64)}; dsh_kb_chat_reader=${'a'.repeat(43)}; dsh_kb_chat_reader=${'b'.repeat(43)}`,
    })).status,
    403,
  )

  // A changing left prefix must neither reset the client's bucket nor
  // reach the downstream limiter. Two clients share the same proxies.
  const login = (client, prefix) => send('POST', '/knowledge/auth/login', {
    origin: 'https://kb.example',
    'x-forwarded-port': '80',
    'x-forwarded-extra': 'ignored',
    'x-forwarded-for': '198.51.100.' + prefix + ', ' + client + ', 192.0.2.10',
  })
  for (let i = 0; i < 30; i += 1) {
    assert.equal((await login('203.0.113.1', i)).status, 401)
  }
  assert.equal(forwarded, '203.0.113.1')
  assert.equal(receivedHeaders['x-forwarded-proto'], 'https')
  assert.equal(receivedHeaders['x-forwarded-port'], undefined)
  assert.equal(receivedHeaders['x-forwarded-extra'], undefined)
  assert.equal(loginHits, 30)
  const limited = await login('203.0.113.1', 30)
  assert.equal(limited.status, 429)
  assert.equal(limited.headers['x-content-type-options'], 'nosniff')
  assert.equal(loginHits, 30)
  assert.equal((await login('203.0.113.2', 31)).status, 401)
  assert.equal(forwarded, '203.0.113.2')
  assert.equal(loginHits, 31)
})

test('gateway strips whitespace-padded security cookies, blocks chat Set-Cookie/HSTS tampering, and survives 1 transient revocation error', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-gw-audit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const tls = certificate(dir)
  const validWorkspace = 'a'.repeat(64)
  let workspaceStatus = 200
  let workspaceChecks = 0
  let lastChatCookie
  let activeChatRes
  const kbServer = createServer((req, res) => {
    if (req.url === '/knowledge/workspace') {
      workspaceChecks += 1
      if (workspaceStatus === 200) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'alice', name: 'Alice' }))
      } else {
        res.writeHead(workspaceStatus, { 'content-type': 'application/json' }).end('{}')
      }
      return
    }
    res.writeHead(200).end('ok')
  })
  t.after(await listen(kbServer, '127.0.0.1', 0))
  const chatServer = createServer((req, res) => {
    lastChatCookie = req.headers.cookie
    if (req.url === '/stream') {
      activeChatRes = res
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: start\n\n')
      return
    }
    res.writeHead(200, {
      'strict-transport-security': 'max-age=0',
      'set-cookie': [
        'dsh_kb_session=forged; Path=/',
        '__Host-kb-workspace=forged; Path=/',
        'dsh_kb_chat_reader=forged; Path=/',
        'theme=dark; Path=/',
      ],
    })
    res.end('ok')
  })
  t.after(await listen(chatServer, '127.0.0.1', 0))

  const web = await startGateway({
    host: '127.0.0.1',
    port: 0,
    publicOrigin: 'https://kb.example',
    knowledge: `http://127.0.0.1:${kbServer.address().port}`,
    workspaces: { alice: `http://127.0.0.1:${chatServer.address().port}` },
    tls,
    revocationIntervalMs: 80,
    workspaceCheckTimeoutMs: 500,
  })
  t.after(() => web.close())

  const send = (path, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = https(
        {
          hostname: '127.0.0.1',
          port: web.port,
          path,
          method: 'GET',
          rejectUnauthorized: false,
          headers: { host: 'kb.example', ...headers },
        },
        (res) => {
          let body = ''
          res.on('data', (c) => (body += c))
          res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }))
        },
      )
      req.on('error', reject)
      req.end()
    })

  // Whitespace-padded security cookie must NEVER leak to chat; chat Set-Cookie for security cookies must be stripped; HSTS must stay enforced.
  const res = await send('/chat', {
    cookie: `__Host-kb-workspace=${validWorkspace}; dsh_kb_session =secret-token; safe=1`,
  })
  assert.equal(res.status, 200)
  assert.equal(lastChatCookie, 'safe=1')
  assert.equal(res.headers['strict-transport-security'], 'max-age=31536000')
  assert.deepEqual(res.headers['set-cookie'], ['theme=dark; Path=/'])

  // Stream revocation resilience: tolerate 1 transient 503 error, immediately close on explicit 401.
  let closed = false
  const streamReady = new Promise((resolve, reject) => {
    const req = https(
      {
        hostname: '127.0.0.1',
        port: web.port,
        path: '/stream',
        method: 'GET',
        rejectUnauthorized: false,
        headers: { host: 'kb.example', cookie: `__Host-kb-workspace=${validWorkspace}` },
      },
      (streamRes) => {
        streamRes.once('data', () => resolve(streamRes))
        streamRes.on('close', () => { closed = true })
      },
    )
    req.on('error', reject)
    req.end()
  })
  const streamRes = await streamReady
  const beforeTransient = workspaceChecks
  workspaceStatus = 503
  while (workspaceChecks < beforeTransient + 1) await new Promise((r) => setTimeout(r, 20))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(closed, false, 'single transient KB error must not kill active stream')
  workspaceStatus = 200
  while (workspaceChecks < beforeTransient + 2) await new Promise((r) => setTimeout(r, 20))
  assert.equal(closed, false)
  // Explicit 401 must immediately close the active stream.
  workspaceStatus = 401
  const closedDone = new Promise((resolve) => {
    if (closed) return resolve()
    streamRes.once('close', resolve)
  })
  await Promise.race([
    closedDone,
    new Promise((_, reject) => setTimeout(() => reject(new Error('stream was not revoked on 401')), 2000)),
  ])
  assert.equal(closed, true)
  activeChatRes?.end()
})
