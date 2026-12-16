// A disposable routing test double. No TLS, DSH, trusted headers or external binds.
// This tests separation of the two HTTP paths, not a deployable proxy.
import { createServer, request, type RequestListener } from 'node:http'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { destination } from '../src/boundaries.ts'

async function fixture(t: TestContext, handler: RequestListener) {
  const app = createServer(handler)
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(
    () =>
      new Promise<void>((resolve) => {
        app.close(() => resolve())
        app.closeAllConnections()
      }),
  )
  const info = app.address()
  if (!info || typeof info === 'string') throw new Error('No port')
  return 'http://127.0.0.1:' + info.port
}

test('HTTP fixture keeps KB content on the index side and chat attachments separate', async (t) => {
  const log: string[] = []
  const service =
    (role: string): RequestListener =>
    (req, res) => {
      const bytes: Buffer[] = []
      req.on('data', (b: Buffer) => bytes.push(b))
      req.on('end', () => {
        log.push([role, req.method, req.url, Buffer.concat(bytes).toString()].join(' '))
        res.end(role)
      })
    }
  const web = await fixture(t, service('web'))
  const kb = await fixture(t, service('kb'))
  const proxy = await fixture(t, (req, res) => {
    const route = destination((req.url ?? '').split('?')[0] ?? '')
    if (route === 'reject') {
      res.writeHead(400).end()
      return
    }
    const peer = request((route === 'kb' ? kb : web) + req.url, { method: req.method }, (r) =>
      r.pipe(res),
    )
    peer.on('error', () => res.writeHead(502).end())
    req.pipe(peer)
  })
  for (const [path, expected, body] of [
    ['/knowledge/upload', 'kb', 'source-bytes'],
    ['/knowledge/documents/id/text', 'kb', ''],
    ['/knowledge/documents/id/raw?revision=r1', 'kb', ''],
    ['/chat/attach', 'web', 'chat-bytes'],
  ] as const) {
    const r = await fetch(proxy + path, body ? { method: 'POST', body } : {})
    assert.equal(await r.text(), expected)
  }
  assert.deepEqual(log, [
    'kb POST /knowledge/upload source-bytes',
    'kb GET /knowledge/documents/id/text ',
    'kb GET /knowledge/documents/id/raw?revision=r1 ',
    'web POST /chat/attach chat-bytes',
  ])
})
