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
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { KnowledgeService, Config } from '../lib/knowledge/index.js'
import { indexHandler, channel, serveIndex } from '../lib/tool-knowledge/index.js'
import { planner, serviceOrigin } from './planner.mjs'

const local = (host) => host === '127.0.0.1' || host === '::1'
const asset = (name) => readFile(new URL(name, import.meta.url))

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
  const home = resolve(config.home)
  process.env.DSH_HOME = home
  delete process.env.DSH_KNOWLEDGE_ALLOW_MEMORY
  if (config.publicOrigin) process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN = config.publicOrigin
  process.env.DSH_KNOWLEDGE_INDEXER_ONLY = '1'
  if (config.bridge) {
    process.env.DSH_KNOWLEDGE_CHAT_READERS = '1'
    process.env.DSH_KNOWLEDGE_REQUIRE_READER = '1'
  }
  await mkdir(home, { recursive: true, mode: 0o700 })
  const lock = new DatabaseSync(join(home, 'server-owner.sqlite'))
  const teardown = [() => lock.close()]
  async function close() {
    const failures = []
    for (const stop of teardown.splice(0).reverse())
      try {
        await stop()
      } catch (e) {
        failures.push(e)
      }
    if (failures.length) throw new AggregateError(failures, 'KB shutdown failed')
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
    const [html, js] = await Promise.all([asset('index.html'), asset('dist/portal.js')])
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
    const settings = Config({
      embeddingProvider: 'none',
      embeddingModel: '',
      rerankModel: '',
      autoInstallOcr: false,
      ...config.knowledge,
      authMode: mode,
      researchPlacement: 'indexer',
      chunkStorePath: join(home, 'storages', 'knowledge-chunks.sqlite'),
    })
    await ctx.plugin(KnowledgeService, settings)
    const service = ctx.get('knowledge')
    await service.whenReady()
    if (service.auth.unavailableReason) throw new Error('Knowledge directory configuration unavailable')
    if (!handler || service.storageUnavailable) throw new Error('KB storage unavailable')
    if (service.getConfig().researchPlacement !== 'indexer')
      await service.setConfig({ researchPlacement: 'indexer' })
    if (process.env.KB_VECTOR_PREWARM === '1') await warmRetrieval(service)
    await finishWarmup?.()
    const account =
      config.publicOrigin?.startsWith('https://') && gatewayAccess(service, config.publicOrigin)
    const serve = (req, res) => {
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      const path = req.url?.split('?')[0]
      if (
        account &&
        req.method === 'POST' &&
        ['/knowledge/auth/login', '/knowledge/auth/logout', '/knowledge/auth/password'].includes(path)
      ) {
        res.once('finish', () => {
          if (res.statusCode < 300) account.forget(req)
        })
      }
      if (path === '/knowledge/infrastructure')
        return infrastructureView(service, config, req, res).catch(() => res.writeHead(503).end())
      if (account && path === '/knowledge/workspace') return account(req, res)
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
          "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; frame-src 'self' blob:",
        )
        res.writeHead(200, {
          'Content-Type': script ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8',
        })
        return res.end(script ? js : html)
      }
      if (path?.startsWith('/knowledge/')) return handler(req, res)
      res.writeHead(404).end()
    }
    const server = config.tls ? https(await certificate(config.tls), serve) : http(serve)
    teardown.push(await listen(server, host, config.port ?? 8780))
    const port = server.address().port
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
    return { origin, port, bridgePort, close, service }
  } catch (error) {
    await close()
    throw error
  }
}

// Finish local warmup before advertising readiness. Do not send probes to
// external providers or touch disabled libraries. A missing encoder must
// leave management and lexical search available for recovery.
export async function warmRetrieval(service) {
  if (!service.isEnabled()) return
  for (const { id } of service.resolveInvocationScope().enabled) {
    if (service.getConfigFor(id).embeddingProvider !== 'local') continue
    const begin = Date.now()
    try {
      const result = await service.warmRetrieval(id, AbortSignal.timeout(600_000))
      console.info('Vector cache warmup', JSON.stringify({
        total: result.total, elapsedMs: Date.now() - begin, ready: !!result.retrieval?.vector?.succeeded,
      }))
    } catch (error) {
      console.warn('Vector cache warmup failed', error.name)
    }
  }
}

// A standalone Cordis context has no terminal logger. Never send the setup
// value to an unattended supervisor's log or to an HTTP endpoint.
export function firstRunNotice(service, terminal) {
  if (service.authMode !== 'local') return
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
    workerData: { kind: 'knowledge-warmup', socket, bridge }, execArgv: [],
  })
  const stopped = new Promise(resolve => worker.once('exit', resolve))
  let closing
  const close = () => closing ??= (async () => {
    worker.postMessage('close')
    await stopped
  })()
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
  const warming = async channel => {
    await channel.read()
    channel.send({ kind: 'warming' })
  }
  const close = []
  if (workerData.socket) close.push(await serveIndex(workerData.socket, warming))
  if (workerData.bridge) close.push((await privateServer(workerData.bridge, warming)).close)
  parentPort.postMessage('ready')
  await once(parentPort, 'message')
  await Promise.all(close.map(stop => stop()))
  parentPort.close()
} else if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.umask(0o077)
  const file = process.argv[2] ?? process.env.KB_CONFIG
  if (!file) throw new Error('Usage: node deploy/server.mjs /path/to/kb.json')
  const instance = await start(JSON.parse(await readFile(file, 'utf8')))
  firstRunNotice(instance.service, process.stderr)
  console.info('Knowledge server ready on port', instance.port)
  for (const name of ['SIGTERM', 'SIGINT'])
    process.once(name, async () => {
      await instance.close()
      process.exit(0)
    })
}
