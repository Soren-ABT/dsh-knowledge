#!/usr/bin/env node
// Dedicated KB host. Uses the same durable domain, workers and routes as the
// plugin, without launching a Harness, chat workspace or model installer.
import { Context } from '@deepseek-ai/cordis'
import { Worker, parentPort, workerData } from 'node:worker_threads'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { certificate, listen } from './net.mjs'
import { configure, infrastructureView } from './infrastructure.mjs'
import { gatewayAccess } from './access.mjs'
import { mkdir, readFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { createServer as http } from 'node:http'
import { createServer as https } from 'node:https'
import { createServer as tls } from 'node:tls'
import { DatabaseSync } from 'node:sqlite'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { KnowledgeService, Config } from '../lib/knowledge/index.js'
import { indexHandler, channel, serveIndex } from '../lib/tool-knowledge/index.js'
import { planner, serviceOrigin } from './planner.mjs'

const local = (host) => host === '127.0.0.1' || host === '::1'
const asset = (name) => readFile(new URL(name, import.meta.url))
const DEFAULT_SOURCE_URL = 'https://github.com/Soren-ABT/dsh-knowledge'
const LOOPBACK_KNOWLEDGE_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\]|::1)(?::\d+)?$/i

function configuredTrustedHosts() {
  const raw = process.env.DSH_KNOWLEDGE_TRUSTED_HOSTS ?? ''
  return new Set(
    raw
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry !== ''),
  )
}

function isLoopbackAddress(address) {
  if (!address) return false
  const normalized = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address
  return normalized === '::1' || normalized === '127.0.0.1' || normalized.startsWith('127.')
}

function hasForwardingHeaders(req) {
  return Object.entries(req.headers).some(
    ([name, value]) => value !== undefined && (name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-')),
  )
}

function isAllowedHost(
  req,
  peerAddress,
  { bindHost, boundPort, publicOriginUrl, infraHosts, healthName, bindLiteral },
) {
  const hostHeader = req.headers.host
  if (typeof hostHeader !== 'string') return false
  const normalized = hostHeader.trim().toLowerCase()
  if (!normalized || /[\s/\\]/.test(normalized)) return false
  if (configuredTrustedHosts().has(normalized)) return true
  if (publicOriginUrl && normalized === publicOriginUrl.host.toLowerCase()) return true
  if ((local(bindHost) || isLoopbackAddress(peerAddress)) && LOOPBACK_KNOWLEDGE_HOST.test(normalized)) return true
  if (infraHosts.has(normalized)) return true
  if (healthName && (normalized === healthName || (boundPort !== undefined && normalized === `${healthName}:${boundPort}`))) {
    return true
  }
  if (bindLiteral && (normalized === bindLiteral || (boundPort !== undefined && normalized === `${bindLiteral}:${boundPort}`))) {
    return true
  }
  return false
}

function isAllowedOrigin(originHeader, hostHeader, publicOriginUrl) {
  if (Array.isArray(originHeader)) return false
  const origin = originHeader.trim()
  const lowered = origin.toLowerCase()
  if (!origin || lowered === 'null') return false
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (parsed.origin.toLowerCase() !== lowered) return false
  if (publicOriginUrl) return lowered === publicOriginUrl.origin.toLowerCase()
  const host = typeof hostHeader === 'string' ? hostHeader.trim().toLowerCase() : ''
  return Boolean(host && (lowered === `http://${host}` || lowered === `https://${host}`))
}

function rejectForbidden(res, message) {
  res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  return res.end(JSON.stringify({ ok: false, error: { code: 'forbidden', message } }))
}

async function loadJsonStorageBackend() {
  try {
    const mod = await import('@deepseek-ai/dsh-storage-json')
    return mod.JsonStorageBackend
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
    const sibling = new URL('../../dsh/packages/storage/storage-json/lib/index.js', import.meta.url)
    const mod = await import(sibling.href)
    return mod.JsonStorageBackend
  }
}

function resolveSourceUrl(raw) {
  const candidate = raw === undefined ? DEFAULT_SOURCE_URL : raw
  if (typeof candidate !== 'string' || !candidate.trim()) {
    throw new Error('sourceUrl must be a valid http(s) URL')
  }
  let parsed
  try {
    parsed = new URL(candidate.trim())
  } catch {
    throw new Error('sourceUrl must be a valid http(s) URL')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('sourceUrl must use http or https')
  }
  return parsed.href
}

function escapeHtml(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function failResponse(res, code = 503) {
  if (res.destroyed || res.writableEnded) return
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify({ ok: false, error: { code: 'unavailable', message: 'Service unavailable.' } }))
}

async function privateServer(cfg, handler) {
  if (!cfg.caFile) throw new Error('Use a dedicated private CA for the bridge')
  const server = tls(
    {
      ...(await certificate(cfg)),
      ca: await readFile(cfg.caFile),
      requestCert: true,
      rejectUnauthorized: true,
      ALPNProtocols: ['knowledge/1'],
      handshakeTimeout: 10000,
    },
    (socket) => {
      if (!socket.authorized || socket.alpnProtocol !== 'knowledge/1') return socket.destroy()
      const conn = channel(socket)
      void handler(conn)
        .catch(() => {
          if (!socket.destroyed && socket.writable) socket.write('{"kind":"error"}\n')
        })
        .finally(() => socket.end())
    },
  )
  server.maxConnections = 128
  const close = await listen(server, cfg.host ?? '127.0.0.1', cfg.port ?? 9444)
  return { port: server.address().port, close }
}

// A server is a process boundary. Never share the global DSH_HOME with chat.
export async function start(input) {
  const config = await configure(input, 'kb')
  const host = config.host ?? '127.0.0.1'
  const mode = config.knowledge?.authMode ?? 'local'
  if (!config.home || !['none', 'local', 'ad'].includes(mode))
    throw new Error('Set an isolated home and a valid auth mode')
  if (!local(host) && config.knowledge?.adBackend === 'mock')
    throw Error('Directory fixtures are loopback only')
  if (!local(host) && (!config.tls || mode === 'none'))
    throw new Error('Remote KB requires HTTPS and sign-in')
  if (mode === 'none' && (config.bridge || config.publicOrigin))
    throw new Error('Anonymous mode is local-only')
  if (config.publicOrigin && serviceOrigin(config.publicOrigin).protocol !== 'https:')
    throw new Error('Use HTTPS for shared services')
  if (config.bridge && !config.publicOrigin)
    throw new Error('Configure the shared public origin before enabling the bridge')
  const sourceUrl = resolveSourceUrl(config.sourceUrl)
  const home = resolve(config.home)
  process.env.DSH_HOME = home
  delete process.env.DSH_KNOWLEDGE_ALLOW_MEMORY
  if (config.publicOrigin) process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN = config.publicOrigin
  else delete process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN
  if (Array.isArray(config.trustedProxies) && config.trustedProxies.length) {
    process.env.DSH_KNOWLEDGE_TRUSTED_PROXIES = config.trustedProxies.join(',')
  }
  process.env.DSH_KNOWLEDGE_INDEXER_ONLY = '1'
  if (config.bridge) {
    process.env.DSH_KNOWLEDGE_CHAT_READERS = '1'
    process.env.DSH_KNOWLEDGE_REQUIRE_READER = '1'
  } else {
    delete process.env.DSH_KNOWLEDGE_CHAT_READERS
    delete process.env.DSH_KNOWLEDGE_REQUIRE_READER
  }
  await mkdir(home, { recursive: true, mode: 0o700 })
  const lock = new DatabaseSync(join(home, 'server-owner.sqlite'))
  const teardown = [() => lock.close()]
  let closing
  function close() {
    return (closing ??= (async () => {
      const failures = []
      for (const stop of teardown.splice(0).reverse())
        try {
          await stop()
        } catch (e) {
          failures.push(e)
        }
      if (failures.length) throw new AggregateError(failures, 'KB shutdown failed')
    })())
  }
  try {
    // OS-released writer lock also works after an unclean Windows exit.
    lock.exec('BEGIN IMMEDIATE')
    // SQLite's startup integrity check is synchronous. A separate event
    // loop can answer the private bridge even while that check runs.
    let finishWarmup
    if (process.env.KB_VECTOR_PREWARM === '1' && (config.socket || config.bridge)) {
      finishWarmup = await warmupListener(config.socket, config.bridge)
      teardown.push(finishWarmup)
    }
    let handler,
      origin = config.publicOrigin
    const [rawHtml, js, JsonStorageBackend] = await Promise.all([
      asset('index.html'),
      asset('dist/portal.js'),
      loadJsonStorageBackend(),
    ])
    const html = Buffer.from(
      rawHtml.toString('utf8').replaceAll('{{SOURCE_URL}}', escapeHtml(sourceUrl)),
      'utf8',
    )
    const ctx = new Context()
    const backend = new JsonStorageBackend(join(home, 'storages'))
    teardown.push(
      () => backend.close(),
      () => ctx.fiber.dispose(),
    )
    await ctx.plugin(Storage)
    ctx.storage.backend.register('json', backend)
    ctx.provide('storageDomain', new DomainFacility(ctx, { backend: 'json' }))
    ctx.provide('webServer', {
      host,
      getOrigin: () => origin,
      register(route) {
        if (route.path !== '/knowledge' || handler) throw new Error('Unexpected web route')
        handler = route.handler
        return () => {
          handler = undefined
        }
      },
    })
    if (config.planner) {
      const model = planner(config.planner)
      process.env.DSH_KNOWLEDGE_RESEARCH_PROVIDER = 'private-router'
      process.env.DSH_KNOWLEDGE_RESEARCH_MODEL = config.planner.model
      ctx.provide('llm', model)
    }
    const knowledgeInput = { ...(config.knowledge ?? {}) }
    delete knowledgeInput.authMode
    delete knowledgeInput.adBackend
    delete knowledgeInput.adMockFile
    delete knowledgeInput.adGroupPolicyFile
    delete knowledgeInput.autoInstallOcr
    delete knowledgeInput.researchPlacement
    delete knowledgeInput.originalCacheMiB
    const settings = Config({
      embeddingProvider: 'none',
      embeddingModel: '',
      rerankModel: '',
      ...knowledgeInput,
      chunkStorePath: join(home, 'storages', 'knowledge-chunks.sqlite'),
    })
    await ctx.plugin(KnowledgeService, settings)
    const service = ctx.get('knowledge')
    await service.whenReady()
    if (service.authMode === undefined) service.authMode = mode
    if (service.auth?.unavailableReason) throw new Error('Knowledge directory configuration unavailable')
    if (!handler || service.storageUnavailable) throw new Error('KB storage unavailable')
    if (typeof service.getConfig === 'function' && service.getConfig().researchPlacement !== undefined && service.getConfig().researchPlacement !== 'indexer') {
      await service.setConfig({ researchPlacement: 'indexer' })
    }
    if (process.env.KB_VECTOR_PREWARM === '1') await warmRetrieval(service)
    await finishWarmup?.()
    const publicOriginUrl = config.publicOrigin ? serviceOrigin(config.publicOrigin) : undefined
    const infraHosts = new Set()
    const addInfraTarget = (target) => {
      if (!target?.knowledge) return
      try {
        infraHosts.add(serviceOrigin(target.knowledge).host.toLowerCase())
      } catch {
        /* ignore malformed target */
      }
    }
    addInfraTarget(config.activeInfrastructure?.target)
    if (config.infrastructureFile) {
      try {
        const infraDoc = JSON.parse(await readFile(config.infrastructureFile, 'utf8'))
        for (const target of Object.values(infraDoc?.targets ?? {})) addInfraTarget(target)
      } catch {
        /* ignore unreadable optional infrastructure file */
      }
    }
    const healthName = typeof config.healthName === 'string' ? config.healthName.trim().toLowerCase() : ''
    const bindLiteral =
      host !== '0.0.0.0' && host !== '::'
        ? (host.includes(':') ? `[${host.toLowerCase()}]` : host.toLowerCase())
        : ''
    let boundPort = config.port && config.port > 0 ? config.port : undefined
    const account =
      config.publicOrigin?.startsWith('https://') && service.auth && gatewayAccess(service, config.publicOrigin)
    const serve = (req, res) => {
      const peerAddress = req.socket?.remoteAddress
      res.setHeader('X-Content-Type-Options', 'nosniff')
      if (req.socket.encrypted) res.setHeader('Strict-Transport-Security', 'max-age=31536000')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      const rawUrl = req.url ?? '/'
      let parsedUrl
      try {
        parsedUrl = new URL(rawUrl, 'http://dsh.internal')
      } catch {
        return res.writeHead(400).end()
      }
      const path = parsedUrl.pathname
      const method = (req.method ?? 'GET').toUpperCase()
      if (mode === 'none') {
        if (hasForwardingHeaders(req)) {
          return rejectForbidden(res, 'Proxied knowledge requests require local or AD authentication')
        }
        if (!isLoopbackAddress(peerAddress)) {
          return rejectForbidden(res, 'Trusted-local knowledge requests must come from this machine')
        }
      }
      if (
        !isAllowedHost(req, peerAddress, {
          bindHost: host,
          boundPort,
          publicOriginUrl,
          infraHosts,
          healthName,
          bindLiteral,
        })
      ) {
        return rejectForbidden(res, 'Untrusted Host header')
      }
      if (mode === 'none' || (method !== 'GET' && method !== 'HEAD')) {
        const rawFetchSite = req.headers['sec-fetch-site']
        if (rawFetchSite !== undefined) {
          const values = Array.isArray(rawFetchSite) ? rawFetchSite : [rawFetchSite]
          if (values.length !== 1 || !['same-origin', 'none'].includes(values[0].trim().toLowerCase())) {
            return rejectForbidden(res, 'Cross-site knowledge requests are not allowed')
          }
        }
        const originHeader = req.headers.origin
        if (originHeader !== undefined && !isAllowedOrigin(originHeader, req.headers.host, publicOriginUrl)) {
          return rejectForbidden(res, 'Cross-origin knowledge requests are not allowed')
        }
      }
      let decodedAuthAction
      if (path.startsWith('/knowledge/')) {
        const parts = path
          .slice('/knowledge'.length)
          .split('/')
          .filter(Boolean)
          .map((segment) => {
            try {
              return decodeURIComponent(segment)
            } catch {
              return segment
            }
          })
        if (parts[0] === 'auth' && parts.length === 2) decodedAuthAction = parts[1]
      }
      if (
        account &&
        req.method === 'POST' &&
        decodedAuthAction &&
        ['login', 'logout', 'password'].includes(decodedAuthAction)
      ) {
        res.once('finish', () => {
          if (res.statusCode < 300) account.forget(req)
        })
      }
      if (path === '/knowledge/infrastructure') {
        return Promise.resolve()
          .then(() => infrastructureView(service, config, req, res))
          .catch(() => failResponse(res, 503))
      }
      if (account && path === '/knowledge/workspace') {
        return Promise.resolve()
          .then(() => account(req, res))
          .catch(() => failResponse(res, 503))
      }
      if (req.method === 'GET' && path === '/healthz') {
        res.writeHead(service.storageUnavailable ? 503 : 200, { 'Content-Type': 'application/json' })
        return res.end(
          JSON.stringify({ service: 'knowledge', version: 1, ready: !service.storageUnavailable }),
        )
      }
      if (
        req.method === 'GET' &&
        ['/', '/knowledge', '/knowledge/', '/knowledge/portal.js'].includes(path)
      ) {
        const script = path.endsWith('.js')
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self'; worker-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; frame-src 'self' blob:",
        )
        res.writeHead(200, {
          'Content-Type': script ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8',
        })
        return res.end(script ? js : html)
      }
      if (path?.startsWith('/knowledge/')) {
        return Promise.resolve()
          .then(() => handler(req, res))
          .catch(() => failResponse(res, 503))
      }
      res.writeHead(404).end()
    }
    const server = config.tls ? https(await certificate(config.tls), serve) : http(serve)
    teardown.push(await listen(server, host, config.port ?? 8780))
    const port = server.address().port
    boundPort = port
    origin ??=
      (config.tls ? 'https://' : 'http://') + (host.includes(':') ? '[' + host + ']' : host) + ':' + port
    let bridgePort
    if (config.bridge || config.socket) {
      const handle = indexHandler(ctx)
      if (config.socket) teardown.push(await serveIndex(config.socket, handle))
      if (config.bridge) {
        const endpoint = await privateServer(config.bridge, handle)
        bridgePort = endpoint.port
        teardown.push(endpoint.close)
      }
    }
    return { origin, port, bridgePort, sourceUrl, close, service }
  } catch (error) {
    await close()
    throw error
  }
}

// Finish local warmup before advertising readiness. Do not send probes to
// external providers or touch disabled libraries. A missing encoder must
// leave management and lexical search available for recovery.
export async function warmRetrieval(service) {
  if (!service.isEnabled() || typeof service.warmRetrieval !== 'function') return
  for (const { id } of service.resolveInvocationScope().enabled) {
    if (service.getConfigFor(id).embeddingProvider !== 'local') continue
    const begin = Date.now()
    try {
      const result = await service.warmRetrieval(id, AbortSignal.timeout(600_000))
      console.info(
        'Vector cache warmup',
        JSON.stringify({
          total: result.total,
          elapsedMs: Date.now() - begin,
          ready: !!result.retrieval?.vector?.succeeded,
        }),
      )
    } catch (error) {
      console.warn('Vector cache warmup failed', error.name)
    }
  }
}

// A standalone Cordis context has no terminal logger. Never send the setup
// value to an unattended supervisor's log or to an HTTP endpoint.
export function firstRunNotice(service, terminal) {
  if (service.authMode !== 'local' || typeof service.bootstrapSetupToken !== 'function') return
  const setup = service.bootstrapSetupToken()
  if (!setup) return
  if (terminal.isTTY) terminal.write('Knowledge first-run setup token: ' + setup + '\n')
  else
    terminal.write(
      'Initialize the local administrator in an interactive terminal before running unattended.\n',
    )
}

export async function warmupListener(socket, bridge) {
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { kind: 'knowledge-warmup', socket, bridge },
    execArgv: [],
  })
  const stopped = new Promise((resolve) => worker.once('exit', resolve))
  let closing
  const close = () =>
    (closing ??= (async () => {
      worker.postMessage('close')
      await stopped
    })())
  try {
    await once(worker, 'message')
    worker.on('error', () => console.warn('Knowledge warmup listener stopped early.'))
    return close
  } catch (error) {
    await worker.terminate()
    throw error
  }
}

if (parentPort && workerData?.kind === 'knowledge-warmup') {
  const warming = async (peer) => {
    await peer.read()
    peer.send({ kind: 'warming' })
  }
  const close = []
  if (workerData.socket) close.push(await serveIndex(workerData.socket, warming))
  if (workerData.bridge) close.push((await privateServer(workerData.bridge, warming)).close)
  parentPort.postMessage('ready')
  await once(parentPort, 'message')
  await Promise.all(close.map((stop) => stop()))
  parentPort.close()
} else if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.umask(0o077)
  const file = process.argv[2] ?? process.env.KB_CONFIG
  if (!file) throw new Error('Usage: node deploy/server.mjs /path/to/kb.json')
  const instance = await start(JSON.parse(await readFile(file, 'utf8')))
  firstRunNotice(instance.service, process.stderr)
  console.info('Knowledge server ready on port', instance.port)
  let shuttingDown = false
  for (const name of ['SIGTERM', 'SIGINT'])
    process.on(name, () => {
      if (shuttingDown) return
      shuttingDown = true
      void instance.close().then(
        () => process.exit(0),
        (error) => {
          console.error('Knowledge shutdown error:', error)
          process.exit(1)
        },
      )
    })
}
