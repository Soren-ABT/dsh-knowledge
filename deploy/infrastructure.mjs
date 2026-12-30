// A deployment profile is a matched KB / bridge / pool. Only operators
// supply endpoints and identity files. A reader can never provide a URL.
import { readFile, rename, writeFile, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { connect } from 'node:tls'
import { isIP } from 'node:net'
import { once } from 'node:events'
import { serviceOrigin, jsonRequest } from './planner.mjs'
import { certificate } from './net.mjs'

const read = async (file) => JSON.parse(await readFile(file, 'utf8'))
const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/
export async function profile(file, name) {
  const config = await read(file)
  name ??= config.active
  if (
    config.version !== 1 ||
    typeof name !== 'string' ||
    !namePattern.test(name) ||
    !Object.hasOwn(config.targets, name)
  )
    throw Error('Unknown deployment profile')
  const target = config.targets[name]
  const kb = serviceOrigin(target.knowledge)
  const router = serviceOrigin(target.router)
  const tls = new URL(target.bridge)
  if (
    tls.protocol !== 'tls:' ||
    !tls.port ||
    tls.port === '0' ||
    tls.pathname ||
    tls.href !== 'tls://' + tls.host ||
    !tls.hostname ||
    !['pinned', 'optional'].includes(target.fallback)
  )
    throw Error('Invalid bridge address or fallback policy')
  return { name, kb, router, tls, target, config }
}

async function bridgeProbe(tls, cfg) {
  const host = tls.hostname.replace(/^\[|\]$/g, '')
  const socket = connect({
    host,
    port: Number(tls.port),
    servername: isIP(host) ? undefined : host,
    ...(await certificate(cfg)),
    ca: await readFile(cfg.caFile),
    ALPNProtocols: ['knowledge/1'],
  })
  try {
    await once(socket, 'secureConnect', { signal: AbortSignal.timeout(5000) })
    if (!socket.authorized || socket.alpnProtocol !== 'knowledge/1')
      throw Error('Bridge version mismatch')
    // An invalid or missing client certificate may be rejected after the TLS 1.3 handshake.
    socket.write('{"kind":"health"}\n')
    socket.setTimeout(5000, () => socket.destroy())
    let line = ''
    for await (const frame of socket) {
      line += String(frame)
      if (line.length > 1024) throw Error('Invalid probe response')
      if (line.includes('\n')) break
    }
    const status = JSON.parse(line)
    if (status.kind !== 'health' || status.version !== 1) throw Error('Incompatible bridge')
  } finally {
    socket.destroy()
  }
}
export async function probe(file, name) {
  const { kb, router, tls, target } = await profile(file, name)
  const options = {
    ca: target.caFile ? await readFile(target.caFile) : undefined,
    signal: AbortSignal.timeout(6000),
  }
  const [knowledge, pool] = await Promise.all([
    jsonRequest(new URL('/healthz', kb), options),
    jsonRequest(new URL('/healthz', router), options),
    bridgeProbe(tls, target.client),
  ])
  if (
    knowledge.service !== 'knowledge' ||
    knowledge.version !== 1 ||
    knowledge.ready !== true ||
    pool.status !== 'ok' ||
    !Number.isInteger(pool.readyWorkers) ||
    pool.readyWorkers < 1
  )
    throw Error('No compatible KB or ready inference worker')
  return {
    knowledge: kb.origin,
    router: router.origin,
    readyWorkers: pool.readyWorkers,
    bridge: 'knowledge/1',
  }
}
// Use an OS-released SQLite write lock so a SIGKILL/OOM never leaves a stale lock behind.
function acquireProfileLock(file) {
  const db = new DatabaseSync(file + '.lock.sqlite')
  try {
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE')
    db.exec('CREATE TABLE IF NOT EXISTS lock_owner (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER, host TEXT, acquired_at TEXT)')
    db.prepare('INSERT OR REPLACE INTO lock_owner (id, pid, host, acquired_at) VALUES (1, ?, ?, ?)')
      .run(process.pid, hostname(), new Date().toISOString())
    return () => {
      try { db.exec('COMMIT') } catch { /* ignore */ }
      db.close()
    }
  } catch (error) {
    try { db.close() } catch { /* ignore */ }
    if (((error?.errcode ?? 0) & 0xff) === 5 || /database is locked/i.test(error?.message ?? '')) {
      throw Error('Deployment configuration is locked by another selection')
    }
    throw error
  }
}

export async function select(file, name) {
  const release = acquireProfileLock(file)
  try {
    return await commitSelection(file, name)
  } finally {
    release()
  }
}
async function commitSelection(file, name) {
  const { config } = await profile(file)
  const next = name === '--rollback' ? config.previous : name
  if (!next) throw Error('No previous profile')
  const result = await probe(file, next)
  const temp = file + '.' + randomUUID() + '.new'
  try {
    await writeFile(
      temp,
      JSON.stringify({ ...config, active: next, previous: config.active }, null, 2) + '\n',
      { mode: 0o600, flag: 'wx' },
    )
    if (JSON.stringify(await read(file)) !== JSON.stringify(config))
      throw Error('Deployment configuration changed during selection')
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
  return result
}
export async function configure(cfg, role) {
  if (!cfg.infrastructureFile) return cfg
  const { name, target } = await profile(cfg.infrastructureFile)
  if (role === 'foreground') {
    const models = Object.fromEntries(
      Object.entries(cfg.models ?? {}).map(([id, value]) => [
        id,
        target.fallback === 'optional' ? value : { ...value, fallbackModels: [] },
      ]),
    )
    return { ...cfg, routerOrigin: target.router, models }
  }
  if (role === 'web') return { ...cfg, knowledge: target.knowledge, caFile: target.caFile }
  if (role === 'kb')
    return {
      ...cfg,
      activeInfrastructure: { name, target },
      planner: cfg.planner && { ...cfg.planner, origin: target.router, caFile: target.caFile },
    }
  if (role === 'chat') {
    const client = target.client
    return {
      DSH_KNOWLEDGE_SERVER_URL: target.bridge,
      DSH_KNOWLEDGE_PUBLIC_ORIGIN: serviceOrigin(cfg.publicOrigin).origin,
      DSH_KNOWLEDGE_TLS_CA: client.caFile,
      DSH_KNOWLEDGE_TLS_CERT: client.certFile,
      DSH_KNOWLEDGE_TLS_KEY: client.keyFile,
      DSH_KNOWLEDGE_CHAT_READERS: '1',
    }
  }
  throw Error('Unknown service')
}

export async function infrastructureView(service, config, req, res) {
  const send = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' })
    res.end(JSON.stringify(body))
  }
  if (req.method !== 'GET' || service.authMode === 'none') return send(403, {})
  const authorized = () => {
    try {
      return service.requirePermission(req, 'settings')
    } catch {
      return null
    }
  }
  const user = authorized()
  if (!user) return send(403, {})
  const current = config.activeInfrastructure
  const planner = config.planner
  const summary = {
    profile: current?.name ?? 'Local configuration',
    kb: current?.target.knowledge ?? config.publicOrigin ?? 'Loopback',
    bridge: config.bridge ? 'knowledge/1' : 'Disabled',
    router: planner?.origin ?? 'Disabled',
    model: planner?.model ?? 'Disabled',
    fallback: current?.target.fallback ?? 'pinned',
    status: 'Disabled',
  }
  if (planner) {
    const admin = config.poolStatusTokenFile
    try {
      const options = {
        signal: AbortSignal.timeout(4000),
        ca: planner.caFile ? await readFile(planner.caFile) : undefined,
        headers: admin ? { authorization: 'Bearer ' + (await readFile(admin, 'utf8')).trim() } : {},
      }
      const pool = await jsonRequest(new URL(admin ? '/v1/pool' : '/healthz', planner.origin), options)
      summary.status = 'Online'
      if (admin) {
        summary.queued = pool.queued
        summary.active = pool.active
        summary.workers = pool.managers.flatMap((manager) =>
          manager.workers.map((w) => ({
            model: w.model,
            state: w.state,
            active: w.active,
            slots: w.slots,
          })),
        )
      } else summary.readyWorkers = pool.readyWorkers
    } catch {
      summary.status = 'Unavailable'
    }
  }
  if (authorized()?.id !== user.id) return send(403, {})
  return send(200, summary)
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [cmd, file, name] = process.argv.slice(2)
  if (!file || !['probe', 'select', 'rollback'].includes(cmd))
    throw Error('Usage: infrastructure.mjs probe|select|rollback FILE [PROFILE]')
  console.log(
    cmd === 'probe'
      ? await probe(file, name)
      : await select(file, cmd === 'rollback' ? '--rollback' : name),
  )
}
