import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { certificate } from './certificate.mjs'
import { writeFile } from 'node:fs/promises'
import { testHome } from './test-home.mjs'
import { join } from 'node:path'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect as tcpConnect } from 'node:net'
import { randomBytes } from 'node:crypto'
import { configure, select, profile, probe } from '../infrastructure.mjs'
import { start, firstRunNotice, warmRetrieval } from '../server.mjs'
import { listen } from '../net.mjs'
import { workspaceMap } from '../web.mjs'
import { IndexClient } from '../../lib/bridge.js'

async function fixture(defer, handler) {
  const server = createServer(handler)
  defer(await listen(server, '127.0.0.1', 0))
  return 'http://127.0.0.1:' + server.address().port
}

test('Standalone server persists data through a restart, serves AGPL source footer, and rejects a second writer', async (t) => {
  const { home } = await testHome(t, 'kb-test-')
  const config = { home, port: 0, knowledge: { authMode: 'none' } }
  const first = await start(config)
  try {
    const html = await (await fetch(first.origin)).text()
    assert.match(html, /portal\.js/)
    assert.match(html, /Corresponding Source/)
    assert.match(html, /https:\/\/github\.com\/Soren-ABT\/dsh-knowledge/)
    assert.equal((await fetch(first.origin + '/knowledge/portal.js')).status, 200)
    assert.equal((await fetch(first.origin + '/healthz')).status, 200)
    const created = await first.service.createBase({ name: 'independent KB' })
    await first.service.addTextDocument({
      baseId: created.id,
      title: 'notice',
      content: 'Aster approved',
    })
    await assert.rejects(start(config), /locked/)
  } finally {
    await first.close()
  }
  const second = await start(config)
  try {
    const bases = await (await fetch(second.origin + '/knowledge/bases')).json()
    assert.equal(bases.value.find((x) => x.name === 'independent KB').documentCount, 1)
  } finally {
    await second.close()
  }
})

test('Reject anonymous shared services, invalid sourceUrl, and duplicate workspace destinations', async () => {
  await assert.rejects(
    start({ home: 'unused', host: '0.0.0.0', knowledge: { authMode: 'none' } }),
    /HTTPS/,
  )
  await assert.rejects(
    start({ home: 'unused', sourceUrl: 'javascript:alert(1)', knowledge: { authMode: 'none' } }),
    /http/,
  )
  assert.throws(() => workspaceMap({ a: 'http://127.0.0.1:5', b: 'http://127.0.0.1:5' }), /isolated/)
})

test('Real mTLS bridge retrieval, indexer planner research, and infrastructure profile switching with SIGKILL lock recovery', async (t) => {
  const { home, defer } = await testHome(t, 'kb-mtls-')
  const tls = certificate(home)
  const tokenFile = join(home, 'router-secret')
  const secret = randomBytes(32).toString('hex')
  await writeFile(tokenFile, secret)

  let steps = 0
  const router = await fixture(defer, async (req, res) => {
    if (req.url === '/healthz') return res.end(JSON.stringify({ status: 'ok', readyWorkers: 1 }))
    const chunks = []
    for await (const part of req) chunks.push(part)
    const body = JSON.parse(Buffer.concat(chunks))
    assert.equal(req.headers.authorization, 'Bearer ' + secret)
    assert.equal(req.headers['x-inference-priority'], 'background')
    assert.equal(body.model, 'local-model')
    const turn = JSON.parse(body.messages[1].content)
    const planned = turn.plan.length > 0
    steps++
    const fn = planned
      ? {
          name: 'finish_research',
          arguments: JSON.stringify({
            findings: [
              {
                source: turn.evidence.find((x) => x.text.includes('Aster approved'))?.source,
                quote: 'Aster approved',
                claim: 'Approved',
              },
            ],
            gaps: [],
          }),
        }
      : {
          name: 'search_library',
          arguments: JSON.stringify({ query: 'Aster', plan: ['Aster decision'] }),
        }
    res.end(
      JSON.stringify({
        choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ function: fn }] } }],
      }),
    )
  })

  const publicOrigin = 'https://research.example.org'
  const instance = await start({
    home,
    port: 0,
    publicOrigin,
    bridge: { ...tls, port: 0 },
    knowledge: { authMode: 'local' },
    planner: { model: 'local-model', tokenFile, origin: router },
  })
  defer(instance.close)
  // Allow bridge retrieval in standalone test mode without an external auth provider.
  delete process.env.DSH_KNOWLEDGE_REQUIRE_READER

  const created = await instance.service.createBase({ name: 'Research' })
  await instance.service.addTextDocument({
    baseId: created.id,
    title: 'notice',
    content: 'Aster approved on May 10',
  })
  await instance.service.waitForIdle()

  const file = join(home, 'deployment.json')
  const target = {
    knowledge: 'http://127.0.0.1:' + instance.port,
    router,
    bridge: 'tls://127.0.0.1:' + instance.bridgePort,
    client: tls,
    fallback: 'pinned',
  }
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      active: 'primary',
      targets: { primary: target, replica: target, invalid: { ...target, router: target.knowledge } },
    }),
  )

  // Simulate a crashed process holding the SQLite selection lock and dying via SIGKILL.
  const killed = spawnSync(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(process.argv[1])
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE')
    process.kill(process.pid, 'SIGKILL')
  `, file + '.lock.sqlite'], { timeout: 5000 })
  assert.equal(killed.signal, 'SIGKILL')

  await assert.rejects(select(file, 'invalid'), /No compatible/)
  assert.equal((await profile(file)).name, 'primary')
  await select(file, 'replica')
  assert.equal((await profile(file)).name, 'replica')
  await select(file, '--rollback')
  assert.equal((await profile(file)).name, 'primary')

  const chatConfig = await configure({ infrastructureFile: file, publicOrigin }, 'chat')
  assert.equal(chatConfig.DSH_KNOWLEDGE_SERVER_URL, target.bridge)
  const foreground = await configure(
    { infrastructureFile: file, models: { main: { fallbackModels: ['other'] } } },
    'foreground',
  )
  assert.deepEqual(foreground.models.main.fallbackModels, [])
  assert.equal(foreground.routerOrigin, router)

  process.env.DSH_KNOWLEDGE_TLS_CA = tls.caFile
  process.env.DSH_KNOWLEDGE_TLS_CERT = tls.certFile
  process.env.DSH_KNOWLEDGE_TLS_KEY = tls.keyFile
  const client = new IndexClient('tls://127.0.0.1:' + instance.bridgePort, publicOrigin)
  defer(() => client.dispose())

  const signal = AbortSignal.timeout(20_000)
  const session = 'session-reader'
  await client.watch(session, 'request-one', undefined, () => {})
  const bases = await client.request(session, signal, { kind: 'bases' })
  assert.equal(bases.bases.length, 1)
  const docs = await client.request(session, signal, { kind: 'documents', baseId: created.id })
  assert.equal(docs.documents.length, 1)
  const result = await client.request(session, signal, { kind: 'search', query: 'Aster', baseIds: [created.id] })
  assert.match(result, /Aster approved/)
  const readResult = await client.request(session, signal, { kind: 'read', documentId: docs.documents[0].id, index: 0 })
  assert.match(readResult, /Aster approved/)

  const report = await client.execute(
    { question: 'Aster decision?', baseId: created.id },
    session,
    signal,
    async () => true,
    async () => assert.fail('Chat must not plan the investigation'),
    () => {},
  )
  assert.equal(report.status, 'complete', JSON.stringify(report.gaps))
  assert.equal(report.usageRecorded, true)
  assert.equal(steps, 2)
})

test('first-run setup is visible only at the local operator terminal', async () => {
  const local = { authMode: 'local', bootstrapSetupToken: () => 'fixture-only' }
  let message = ''
  const write = (line) => {
    message += line
  }
  firstRunNotice(local, { write, isTTY: false })
  assert.doesNotMatch(message, /fixture-only/)
  message = ''
  firstRunNotice(local, { write, isTTY: true })
  assert.match(message, /fixture-only/)
  message = ''
  firstRunNotice({ ...local, bootstrapSetupToken: () => undefined }, { write, isTTY: true })
  assert.equal(message, '')
})

test('startup warms only enabled local encoders through the unmetered path', async () => {
  const calls = []
  const service = {
    isEnabled: () => true,
    resolveInvocationScope: () => ({ enabled: [{ id: 'remote' }, { id: 'local' }] }),
    getConfigFor: id => ({ embeddingProvider: id === 'remote' ? 'openai' : 'local' }),
    async warmRetrieval(id, signal) {
      calls.push([id, signal.aborted])
      return { total: 15, retrieval: { vector: { succeeded: true } } }
    },
  }
  await warmRetrieval(service)
  await warmRetrieval({ ...service, isEnabled: () => false })
  assert.deepEqual(calls, [['local', false]])
})

test('Audit #16A: standalone server rejects DNS rebinding Host, proxy headers, and cross-site/null-Origin CSRF', async (t) => {
  const sendRaw = (port, method, path, headers = {}, body) =>
    new Promise((resolve, reject) => {
      const req = httpRequest({ hostname: '127.0.0.1', port, method, path, headers }, (res) => {
        let data = ''
        res.on('data', (chunk) => { data += String(chunk) })
        res.on('end', () => resolve({ status: res.statusCode, body: data }))
      })
      req.on('error', reject)
      if (body !== undefined) req.write(body)
      req.end()
    })

  // 1. Local authMode='none' server rejects foreign Host, proxy headers, and cross-site/null-Origin requests on ALL routes.
  const { home: noneHome, defer: deferNone } = await testHome(t, 'kb-sec-none-')
  const noneServer = await start({ home: noneHome, port: 0, knowledge: { authMode: 'none' } })
  deferNone(noneServer.close)
  const nonePort = noneServer.port

  assert.equal((await sendRaw(nonePort, 'GET', '/healthz', { host: 'evil.rebind.example' })).status, 403)
  assert.equal((await sendRaw(nonePort, 'GET', '/', { host: 'evil.rebind.example' })).status, 403)
  assert.equal((await sendRaw(nonePort, 'GET', '/knowledge/bases', { host: 'evil.rebind.example' })).status, 403)
  assert.equal((await sendRaw(nonePort, 'GET', '/knowledge/bases', { host: `127.0.0.1:${nonePort}`, 'x-forwarded-for': '203.0.113.5' })).status, 403)
  assert.equal((await sendRaw(nonePort, 'GET', '/knowledge/bases', { host: `127.0.0.1:${nonePort}`, 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await sendRaw(nonePort, 'GET', '/knowledge/bases', { host: `127.0.0.1:${nonePort}`, 'sec-fetch-site': 'same-site' })).status, 403)
  assert.equal((await sendRaw(nonePort, 'GET', '/knowledge/bases', { host: `127.0.0.1:${nonePort}`, origin: 'null' })).status, 403)
  assert.equal((await sendRaw(nonePort, 'GET', '/knowledge/bases', { host: `127.0.0.1:${nonePort}`, origin: 'https://evil.example' })).status, 403)
  assert.equal(
    (await sendRaw(nonePort, 'POST', '/knowledge/bases', {
      host: `127.0.0.1:${nonePort}`,
      'content-type': 'application/json',
      origin: 'null',
    }, JSON.stringify({ name: 'csrf' }))).status,
    403,
  )
  // Legitimate loopback same-origin request succeeds, and DSH_KNOWLEDGE_TRUSTED_HOSTS allows configured alias.
  assert.equal((await sendRaw(nonePort, 'GET', '/knowledge/bases', {
    host: `127.0.0.1:${nonePort}`,
    'sec-fetch-site': 'same-origin',
    origin: `http://127.0.0.1:${nonePort}`,
  })).status, 200)
  const prevTrusted = process.env.DSH_KNOWLEDGE_TRUSTED_HOSTS
  process.env.DSH_KNOWLEDGE_TRUSTED_HOSTS = 'kb.local.alias:8780'
  try {
    assert.equal((await sendRaw(nonePort, 'GET', '/knowledge/bases', { host: 'kb.local.alias:8780' })).status, 200)
  } finally {
    if (prevTrusted === undefined) delete process.env.DSH_KNOWLEDGE_TRUSTED_HOSTS
    else process.env.DSH_KNOWLEDGE_TRUSTED_HOSTS = prevTrusted
  }

  // 2. Configured publicOrigin enforces matching Host (while keeping loopback GET /healthz probe working) and CSRF checks on non-GET/HEAD.
  const { home: pubHome, defer: deferPub } = await testHome(t, 'kb-sec-pub-')
  const pubServer = await start({
    home: pubHome,
    port: 0,
    publicOrigin: 'https://kb.corp.example',
    knowledge: { authMode: 'local' },
  })
  deferPub(pubServer.close)
  const pubPort = pubServer.port

  assert.equal((await sendRaw(pubPort, 'GET', '/knowledge/bases', { host: 'evil.rebind.example' })).status, 403)
  assert.equal((await sendRaw(pubPort, 'GET', '/healthz', { host: 'evil.rebind.example' })).status, 403)
  assert.equal((await sendRaw(pubPort, 'GET', '/healthz', { host: `127.0.0.1:${pubPort}` })).status, 200)
  assert.equal((await sendRaw(pubPort, 'GET', '/healthz', { host: 'kb.corp.example' })).status, 200)

  // Raw HTTP/1.0 request without a Host header must fail closed with 403 on both servers.
  const sendHttp10NoHost = (port) =>
    new Promise((resolve, reject) => {
      const socket = tcpConnect(port, '127.0.0.1', () => {
        socket.write('GET /healthz HTTP/1.0\r\n\r\n')
      })
      let data = ''
      socket.on('data', (chunk) => { data += chunk.toString('utf8') })
      socket.on('end', () => resolve(data))
      socket.on('error', reject)
    })
  assert.match(await sendHttp10NoHost(nonePort), /^HTTP\/1\.1 403 /)
  assert.match(await sendHttp10NoHost(pubPort), /^HTTP\/1\.1 403 /)
  assert.equal(
    (await sendRaw(pubPort, 'POST', '/knowledge/bases', {
      host: 'kb.corp.example',
      'content-type': 'application/json',
      'sec-fetch-site': 'cross-site',
    }, JSON.stringify({ name: 'csrf' }))).status,
    403,
  )
  assert.equal(
    (await sendRaw(pubPort, 'POST', '/knowledge/bases', {
      host: 'kb.corp.example',
      'content-type': 'application/json',
      origin: 'null',
    }, JSON.stringify({ name: 'csrf' }))).status,
    403,
  )
  assert.equal(
    (await sendRaw(pubPort, 'POST', '/knowledge/bases', {
      host: 'kb.corp.example',
      'content-type': 'application/json',
      origin: 'https://evil.example',
    }, JSON.stringify({ name: 'csrf' }))).status,
    403,
  )
  // Valid publicOrigin + same-origin passes the server guard and reaches route handling.
  assert.equal(
    (await sendRaw(pubPort, 'POST', '/knowledge/bases', {
      host: 'kb.corp.example',
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
      origin: 'https://kb.corp.example',
    }, JSON.stringify({ name: 'valid-origin' }))).status,
    200,
  )
})

test('Audit #17A: 0.0.0.0 TLS standalone server with publicOrigin + healthName serves /healthz for ready.mjs, web.mjs, and infrastructure probe while rejecting untrusted Host', async (t) => {
  const { home, defer } = await testHome(t, 'kb-sec-0000-')
  const tls = certificate(home)
  const publicOrigin = 'https://kb.corp.example'
  const router = await fixture(defer, (_req, res) => res.end(JSON.stringify({ status: 'ok', readyWorkers: 1 })))

  const server = await start({
    home,
    host: '0.0.0.0',
    port: 0,
    publicOrigin,
    healthName: 'kb.internal',
    tls,
    bridge: { ...tls, port: 0 },
    knowledge: { authMode: 'local' },
  })
  defer(server.close)

  const sendTls = (path, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = httpsRequest(
        {
          hostname: '127.0.0.1',
          port: server.port,
          path,
          method: 'GET',
          rejectUnauthorized: false,
          headers,
        },
        (res) => {
          let data = ''
          res.on('data', (chunk) => { data += String(chunk) })
          res.on('end', () => resolve({ status: res.statusCode, body: data }))
        },
      )
      req.on('error', reject)
      req.end()
    })

  // healthName, healthName:port, publicOrigin host (ready.mjs & web.mjs), and loopback peer host all succeed on /healthz.
  assert.equal((await sendTls('/healthz', { host: 'kb.internal' })).status, 200)
  assert.equal((await sendTls('/healthz', { host: `kb.internal:${server.port}` })).status, 200)
  assert.equal((await sendTls('/healthz', { host: 'kb.corp.example' })).status, 200)
  assert.equal((await sendTls('/healthz', { host: `127.0.0.1:${server.port}` })).status, 200)
  // Untrusted DNS-rebinding host is rejected with 403.
  assert.equal((await sendTls('/healthz', { host: 'evil.rebind.example' })).status, 403)

  // infrastructure.mjs probe() succeeds against the 0.0.0.0 TLS KB with loopback target URL.
  const infraFile = join(home, 'infra.json')
  await writeFile(
    infraFile,
    JSON.stringify({
      version: 1,
      active: 'primary',
      targets: {
        primary: {
          knowledge: `https://127.0.0.1:${server.port}`,
          router,
          bridge: `tls://127.0.0.1:${server.bridgePort}`,
          caFile: tls.caFile,
          client: tls,
          fallback: 'pinned',
        },
      },
    }),
  )
  const probed = await probe(infraFile, 'primary')
  assert.equal(probed.bridge, 'knowledge/1')
  assert.equal(probed.readyWorkers, 1)
})
