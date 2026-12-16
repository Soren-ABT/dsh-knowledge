#!/usr/bin/env node
import { createServer, request as https } from 'node:https'
import { request as http } from 'node:http'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { certificate, listen } from './net.mjs'
import { jsonRequest, serviceOrigin } from './planner.mjs'

import { configure } from './infrastructure.mjs'
import { isIP } from 'node:net'
function tlsName(url) {
  const name = url.hostname.replace(/^\[|\]$/g, '')
  return isIP(name) ? '' : name
}

function destination(req) {
  const path = req.url?.split('?')[0] ?? ''
  if (
    !path.startsWith('/') ||
    path.includes('//') ||
    /[\\\s]/.test(path) ||
    path.split('/').some((p) => p === '..' || p === '.') ||
    /%(2f|5c|2e)/i.test(path)
  )
    return
  return path === '/knowledge' || path.startsWith('/knowledge/') ? 'kb' : 'chat'
}

export function workspaceMap(entries) {
  const map = new Map()
  const used = new Set()
  for (const [id, origin] of Object.entries(entries)) {
    const address = serviceOrigin(origin)
    if (!id || used.has(address.origin))
      throw new Error('Assign each employee an isolated Harness endpoint')
    used.add(address.origin)
    map.set(id, address)
  }
  return map
}

function workspaceCookie(req) {
  return req.headers.cookie?.split(/;\s*/).find((s) => /^__Host-kb-workspace=[a-f0-9]{64}$/.test(s))
}

export async function startGateway(input) {
  const cfg = await configure(input, 'web')
  const origin = serviceOrigin(cfg.publicOrigin)
  if (origin.protocol !== 'https:') throw new Error('Use an HTTPS employee origin')
  const kb = serviceOrigin(cfg.knowledge)
  const chats = workspaceMap(cfg.workspaces)
  const ca = cfg.caFile ? await readFile(cfg.caFile) : undefined
  async function current(req) {
    let cookie = workspaceCookie(req)
    if (!cookie) return
    const prompt = ['/api/session/prompt', '/api/session/prompt/research-reader'].includes(req.url?.split('?')[0])
    if (prompt) {
      const delegation = req.headers.cookie
        ?.split(/;\s*/)
        .find((pair) => /^dsh_kb_chat_reader=[A-Za-z0-9_-]{43}$/.test(pair))
      if (!delegation) return
      cookie += '; ' + delegation
    }
    const result = await jsonRequest(new URL('/knowledge/workspace', kb), {
      headers: { cookie, host: origin.host, ...(prompt ? { 'x-kb-check-reader': '1' } : {}) },
      ca,
      servername: tlsName(kb),
      signal: AbortSignal.timeout(5000),
    }).catch(() => undefined)
    return result?.id && chats.has(result.id) ? result : undefined
  }

  async function forward(req, res, upgrade, head) {
    const reject = (code) => {
      if (upgrade) return res.destroy()
      if (res.headersSent) return res.destroy()
      if (code === 401 && req.method === 'GET' && req.headers.accept?.includes('text/html')) {
        return res
          .writeHead(303, { location: '/knowledge/?next=chat', 'cache-control': 'no-store' })
          .end()
      }
      res.writeHead(code, { 'cache-control': 'no-store' }).end()
    }
    if (req.method === 'GET' && req.url === '/healthz' && !upgrade) {
      const check = await jsonRequest(new URL('/healthz', kb), {
        ca,
        signal: AbortSignal.timeout(4000),
      }).catch(() => null)
      return res
        .writeHead(check?.ready && check.version === 1 ? 200 : 503, {
          'content-type': 'application/json',
        })
        .end(JSON.stringify({ ready: check?.ready === true && check.version === 1 }))
    }
    const target = destination(req)
    if (
      !target ||
      req.headers.host !== origin.host ||
      (req.headers.origin && req.headers.origin !== origin.origin)
    )
      return reject(403)
    if (upgrade && (target !== 'chat' || req.headers.origin !== origin.origin)) return reject(403)
    if (
      target === 'kb' &&
      req.url?.startsWith('/knowledge/auth/') &&
      req.method === 'POST' &&
      req.headers.origin !== origin.origin
    )
      return reject(403)
    const user = target === 'chat' ? await current(req) : undefined
    if (target === 'chat' && !user) return reject(401)
    if (req.url === '/_workspace' && user && !upgrade) {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      return res.end(JSON.stringify({ id: user.id, name: user.name }))
    }
    const url = target === 'kb' ? kb : chats.get(user.id)
    const headers = {
      ...req.headers,
      host: origin.host,
      'x-forwarded-proto': 'https',
      'x-forwarded-for': req.socket.remoteAddress,
    }
    for (const key of [
      'forwarded',
      'x-kb-check-reader',
      'x-real-ip',
      'x-forwarded-host',
      'x-inference-user',
      'x-remote-user',
      'x-forwarded-user',
      'proxy-authorization',
    ])
      delete headers[key]
    if (target === 'chat') {
      const filtered = (headers.cookie ?? '')
        .split(/;\s*/)
        .filter(
          (pair) => !pair.startsWith('__Host-kb-workspace=') && !pair.startsWith('dsh_kb_session='),
        )
      headers.cookie = filtered.join('; ')
    } else {
      delete headers.authorization
      headers.cookie = (headers.cookie ?? '')
        .split(/;\s*/)
        .filter((s) => s.startsWith('dsh_kb_session=') || s.startsWith('__Host-kb-workspace='))
        .join('; ')
    }
    const peer = (url.protocol === 'https:' ? https : http)(
      {
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || undefined,
        path: req.url,
        method: req.method,
        headers,
        ca,
        servername: tlsName(url),
      },
      (response) => {
        if (upgrade) {
          response.destroy()
          return reject(502)
        }
        if (target === 'kb') response.headers['x-knowledge-gateway'] = '1'
        res.writeHead(response.statusCode, response.headers)
        response.on('error', () => res.destroy())
        response.pipe(res)
      },
    )
    let timer
    function cleanup() {
      clearInterval(timer)
      peer.destroy()
    }
    res.on('close', cleanup)
    peer.on('error', () => reject(502))
    if (user) {
      // Long-lived HTTP streams and WebSockets need revocation checks too.
      timer = setInterval(async () => {
        if ((await current(req))?.id !== user.id) res.destroy()
      }, 5000)
      timer.unref()
    }
    if (upgrade) {
      peer.on('upgrade', (response, socket, rest) => {
        res.write('HTTP/1.1 101 Switching Protocols\r\n')
        for (let i = 0; i < response.rawHeaders.length; i += 2)
          res.write(response.rawHeaders[i] + ': ' + response.rawHeaders[i + 1] + '\r\n')
        res.write('\r\n')
        if (rest.length) res.write(rest)
        if (head.length) socket.write(head)
        res.on('error', () => socket.destroy()).on('close', () => socket.destroy())
        socket.on('error', () => res.destroy()).on('close', () => res.destroy())
        res.pipe(socket).pipe(res)
      })
      peer.end()
    } else req.pipe(peer)
  }
  const server = createServer(
    await certificate(cfg.tls),
    (req, res) => void forward(req, res, false).catch(() => res.destroy()),
  )
  server.on(
    'upgrade',
    (req, socket, head) => void forward(req, socket, true, head).catch(() => socket.destroy()),
  )
  const close = await listen(server, cfg.host ?? '127.0.0.1', cfg.port ?? 443)
  return { port: server.address().port, close }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const web = await startGateway(JSON.parse(await readFile(process.argv[2], 'utf8')))
  console.info('Gateway ready on port', web.port)
  for (const name of ['SIGINT', 'SIGTERM'])
    process.once(name, async () => {
      await web.close()
      process.exit(0)
    })
}
