import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile, rm, mkdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { request as https } from 'node:https'
import { randomBytes, createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { configure, select, profile } from '../infrastructure.mjs'
import { start, firstRunNotice, warmRetrieval } from '../server.mjs'
import { listen } from '../net.mjs'
import { startGateway, workspaceMap } from '../web.mjs'
import { IndexClient } from '../../lib/bridge.js'

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'kb-test-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }))
  return dir
}
function certificate(dir) {
  const certFile = join(dir, 'test.pem'),
    keyFile = join(dir, 'key.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost,DNS:research.example.org',
      '-keyout',
      keyFile,
      '-out',
      certFile,
    ],
    { stdio: 'ignore' },
  )
  return { certFile, keyFile, caFile: certFile }
}
async function fixture(t, handler) {
  const server = createServer(handler)
  t.after(await listen(server, '127.0.0.1', 0))
  return 'http://127.0.0.1:' + server.address().port
}
test('Standalone server persists data through a restart and rejects a second writer', async (t) => {
  const home = await temporary(t)
  const config = { home, port: 0, knowledge: { authMode: 'none' } }
  const first = await start(config)
  try {
    assert.match(await (await fetch(first.origin)).text(), /portal.js/)
    assert.equal((await fetch(first.origin + '/knowledge/portal.js')).status, 200)
    assert.equal((await fetch(first.origin + '/healthz')).status, 200)
    await assert.rejects(first.service.setConfig({ researchPlacement: 'harness' }), /indexing server/)
    const configUrl = first.origin + '/knowledge/config'
    assert.equal((await (await fetch(configUrl)).json()).value.researchIndexerOnly, true)
    const updated = await fetch(configUrl, {
      method: 'PUT',
      headers: {
        origin: first.origin,
        'x-dsh-knowledge-management': '1',
        'content-type': 'application/json',
      },
      body: '{"topK":4}',
    })
    assert.equal((await updated.json()).value.researchIndexerOnly, true)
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

test('Reject anonymous shared services and duplicate workspace destinations', async () => {
  await assert.rejects(
    start({ home: 'unused', host: '0.0.0.0', knowledge: { authMode: 'none' } }),
    /HTTPS/,
  )
  assert.throws(() => workspaceMap({ a: 'http://127.0.0.1:5', b: 'http://127.0.0.1:5' }), /isolated/)
})

test('Two readers, gateway login, real mTLS retrieval and indexer research use one KB', async (t) => {
  const home = await temporary(t)
  const tls = certificate(home)
  const adMockFile = join(home, 'users.json'),
    adGroupPolicyFile = join(home, 'roles.json')
  const accounts = {
    alice: { password: 'fixture-a', groups: ['reader', 'manager'], paths: ['**'] },
    bob: { password: 'fixture-b', groups: ['reader'], paths: [] },
  }
  const tokenFile = join(home, 'router-secret')
  const secret = randomBytes(32).toString('hex')
  await Promise.all([
    writeFile(adMockFile, JSON.stringify({ users: accounts })),
    writeFile(
      adGroupPolicyFile,
      JSON.stringify({ read: ['reader'], settings: ['manager'], sync: ['manager'] }),
    ),
    writeFile(tokenFile, secret),
  ])
  const chats = []
  const upstream = (id) =>
    fixture(t, (req, res) => {
      chats.push({ id, path: req.url, cookie: req.headers.cookie })
      res.end('history-' + id)
    })
  const [alice, bob] = await Promise.all([upstream('alice'), upstream('bob')])
  let steps = 0
  const router = await fixture(t, async (req, res) => {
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
    knowledge: { authMode: 'ad', adBackend: 'mock', adMockFile, adGroupPolicyFile },
    planner: { model: 'local-model', tokenFile, origin: router },
  })
  t.after(instance.close)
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
  const web = await startGateway({
    publicOrigin,
    port: 0,
    tls,
    workspaces: { alice, bob },
    infrastructureFile: file,
  })
  t.after(web.close)
  const send = (path, cookie = '', body) =>
    new Promise((resolve, reject) => {
      const request = https(
        {
          hostname: '127.0.0.1',
          port: web.port,
          ca: readFileSync(tls.caFile),
          path,
          method: body ? 'POST' : 'GET',
          headers: {
            host: 'research.example.org',
            origin: publicOrigin,
            cookie,
            'content-type': 'application/json',
            'x-dsh-knowledge-management': '1',
          },
        },
        (res) => {
          const chunks = []
          res.on('data', (chunk) => chunks.push(chunk))
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              gateway: res.headers['x-knowledge-gateway'],
              body: Buffer.concat(chunks).toString(),
              cookies: res.headers['set-cookie'] ?? [],
            }),
          )
        },
      )
      request.on('error', reject)
      request.end(body ? JSON.stringify(body) : undefined)
    })
  async function login(username) {
    const auth = await send('/knowledge/auth/login', '', {
      username,
      password: accounts[username].password,
    })
    assert.equal(auth.status, 200, auth.body)
    assert.equal(auth.gateway, '1')
    const cookie = auth.cookies[0].split(';')[0]
    const session = await send('/knowledge/workspace', cookie, {})
    assert.equal(session.status, 200, session.body)
    const lifetime = Number(/Max-Age=(\d+)/i.exec(auth.cookies[0])[1])
    const workspaceLifetime = Number(/Max-Age=(\d+)/i.exec(session.cookies[0])[1])
    assert.ok(workspaceLifetime <= lifetime && workspaceLifetime >= lifetime - 2)
    return {
      cookie,
      ticket: auth.cookies[1].split(';')[0].split('=')[1],
      workspace: session.cookies[0].split(';')[0],
    }
  }
  assert.equal((await send('/history')).status, 401)
  const a = await login('alice'),
    b = await login('bob')
  assert.equal((await send('/history', a.workspace)).body, 'history-alice')
  assert.equal((await send('/history', b.workspace)).body, 'history-bob')
  assert.ok(!chats.some((row) => row.cookie?.includes('workspace=')))
  assert.equal((await send('/knowledge/infrastructure', b.cookie)).status, 403)
  const dashboard = JSON.parse((await send('/knowledge/infrastructure', a.cookie)).body)
  assert.equal(dashboard.readyWorkers, 1)
  assert.ok(!JSON.stringify(dashboard).includes(tokenFile))
  const created = await send('/knowledge/bases', a.cookie, { name: 'Research' })
  assert.equal(created.status, 200, created.body)
  const id = JSON.parse(created.body).value.id
  const upload = await send('/knowledge/bases/' + id + '/files-batch', a.cookie, {
    files: [{ fileName: 'notice.md', contentBase64: Buffer.from('Aster approved').toString('base64') }],
  })
  assert.equal(upload.status, 200, upload.body)
  await t.waitFor(
    () => assert.ok(instance.service.listBases().some((b) => b.id === id && b.chunkCount > 0)),
    { timeout: 5000 },
  )
  assert.equal(chats.length, 2)
  const prompt = (workspace, ticket) =>
    send('/api/session/prompt', workspace + '; dsh_kb_chat_reader=' + ticket, {})
  assert.equal((await prompt(a.workspace, b.ticket)).status, 401)
  assert.equal((await prompt(a.workspace, a.ticket)).body, 'history-alice')
  process.env.DSH_KNOWLEDGE_TLS_CA = tls.caFile
  process.env.DSH_KNOWLEDGE_TLS_CERT = tls.certFile
  process.env.DSH_KNOWLEDGE_TLS_KEY = tls.keyFile
  const client = new IndexClient('tls://127.0.0.1:' + instance.bridgePort, publicOrigin)
  t.after(() => client.dispose())
  const signal = AbortSignal.timeout(20000)
  const session = 'session-reader'
  await client.watch(session, 'request-one', undefined, () => {}, a.ticket)
  const result = await client.request(session, signal, { kind: 'search', query: 'Aster', baseIds: [id] })
  assert.match(result, /Aster approved/)
  const report = await client.execute(
    { question: 'Aster decision?', baseId: id },
    session,
    signal,
    async () => true,
    async () => assert.fail('Chat must not plan the investigation'),
    () => {},
  )
  assert.equal(report.status, 'complete', JSON.stringify(report.gaps))
  assert.equal(report.usageRecorded, true)
  assert.equal(steps, 2)
  await send('/knowledge/auth/logout', a.cookie, {})
  assert.equal((await send('/history', a.workspace)).status, 401)
  assert.equal((await send('/history', b.workspace)).status, 200)
  await assert.rejects(client.request(session, signal, { kind: 'bases' }))
  assert.equal(
    (
      await send('/knowledge/auth/login', b.workspace, {
        username: 'alice',
        password: accounts.alice.password,
      })
    ).status,
    200,
  )
  assert.equal((await send('/history', b.workspace)).status, 401)
})

test('deleting a durable base collects only that library’s external cache', async (t) => {
  const home = await temporary(t)
  const config = { home, port: 0, knowledge: { authMode: 'none', originalCacheMiB: 1 } }
  const dir = (id) => join(home, 'cache', 'kb-originals', createHash('sha256').update(id).digest('hex'))
  const first = await start(config)
  let removed, retained
  try {
    removed = dir((await first.service.createBase({ name: 'Delete' })).id)
    const id = first.service.listBases().find((b) => b.name === 'Delete').id
    retained = dir((await first.service.createBase({ name: 'Keep' })).id)
    for (const folder of [removed, retained]) {
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'marker'), 'fixture')
    }
    await first.service.deleteBase(id)
  } finally {
    await first.close()
  }
  const next = await start(config)
  try {
    await assert.rejects(stat(removed), { code: 'ENOENT' })
    assert.ok((await stat(join(retained, 'marker'))).isFile())
  } finally {
    await next.close()
  }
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
