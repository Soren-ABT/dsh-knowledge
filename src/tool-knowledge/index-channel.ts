import { createConnection, createServer, isIP, type Socket } from 'node:net'
import { lstat, readFile, unlink } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { duplexPair, type Duplex } from 'node:stream'
import { once } from 'node:events'
import { connect as connectTLS } from 'node:tls'

/** Maximum buffered timeline events per channel before backpressure disconnects. */
export const MAX_INDEX_EVENTS = 128

/** Race a promise against an optional AbortSignal, cleaning up the listener. */
export function untilAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    void promise.then(() => {}, () => {})
    return Promise.reject(signal.reason)
  }
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

// One conversation per stream. There is intentionally no public TCP listener.
// On separate machines the operator forwards the private socket over a
// mutually authenticated tunnel. Only the service account can enter its dir.
export async function privatePath(path: string) {
  if (process.platform === 'win32' || !isAbsolute(path) || Buffer.byteLength(path) > 103) {
    throw new Error('The index connection requires an absolute Unix socket path under 104 bytes.')
  }
  const dir = await lstat(dirname(path))
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077)) {
    throw new Error('Use a private directory owned by this service account (mode 0700).')
  }
}

const limit = 2 * 1024 * 1024
// Keep consuming the socket while the peer is waiting for inference. A
// suspended async iterator would observe a disconnect only on the next read.
export function channel(socket: Duplex) {
  const end = new AbortController()
  const queue: { value: object; bytes: number }[] = []
  let buffered = 0
  let pending = ''
  let reader: { resolve: (value: object) => void; reject: (error: Error) => void } | undefined
  const close = () => {
    end.abort()
    reader?.reject(new Error('Indexer disconnected.'))
    reader = undefined
  }
  socket.on('error', close).once('close', close).once('end', close)
  if ('setTimeout' in socket) (socket as Socket).setTimeout(510_000, () => socket.destroy())
  socket.setEncoding('utf8')
  socket.on('data', (data: string) => {
    pending += data
    try {
      let at: number
      while ((at = pending.indexOf('\n')) >= 0) {
        const raw = pending.slice(0, at)
        pending = pending.slice(at + 1)
        const bytes = Buffer.byteLength(raw)
        if (bytes > limit || buffered + bytes > 2 * limit || queue.length >= MAX_INDEX_EVENTS + 4) throw new Error()
        const value = JSON.parse(raw)
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
        if (reader) {
          reader.resolve(value)
          reader = undefined
        } else {
          queue.push({ value, bytes })
          buffered += bytes
        }
      }
      if (Buffer.byteLength(pending) > limit) throw new Error()
    } catch {
      close()
      socket.destroy()
    }
  })
  return {
    signal: end.signal,
    send(data: unknown) {
      end.signal.throwIfAborted()
      const text = JSON.stringify(data)
      if (Buffer.byteLength(text) > limit || socket.writableLength > limit) throw new Error('Index output limit exceeded.')
      socket.write(text + '\n')
    },
    async read(): Promise<any> {
      if (reader) throw new Error('A read is already pending.')
      const item = queue.shift()
      if (item) {
        buffered -= item.bytes
        return item.value
      }
      if (end.signal.aborted) throw new Error('Indexer disconnected.')
      return new Promise<object>((resolve, reject) => { reader = { resolve, reject } })
    },
  }
}

export type Channel = ReturnType<typeof channel>

// For the standalone KB, negotiate a separate, certificate-authenticated
// protocol on the private port. Never fall back to a less restricted service.
async function networkConnection(endpoint: string) {
  const url = new URL(endpoint)
  if (url.protocol !== 'tls:' || !url.hostname || !url.port || url.port === '0' ||
      url.username || url.password || url.pathname || url.search || url.hash) {
    throw new Error('Expected tls://hostname:port for the knowledge service.')
  }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const [ca, cert, key] = await Promise.all(['CA', 'CERT', 'KEY'].map(name => {
    const file = process.env['DSH_KNOWLEDGE_TLS_' + name]
    if (!file) throw new Error('Missing knowledge TLS ' + name + ' file.')
    return readFile(file)
  }))
  return connectTLS({
    host, port: Number(url.port), servername: isIP(host) ? undefined : host,
    ca, cert, key, minVersion: 'TLSv1.3', rejectUnauthorized: true, ALPNProtocols: ['knowledge/1'],
  })
}

export type IndexEndpoint = string | ((connection: Channel) => Promise<void>)

export async function exchange<T>(path: IndexEndpoint, signal: AbortSignal, work: (connection: Channel) => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  // A combined reader uses the same frame limits, authorization, and request
  // handler as a remote reader, with no listener or OS-specific socket path.
  if (typeof path === 'function') {
    const [client, server] = duplexPair()
    const peer = channel(client)
    void path(channel(server)).catch(() => {
      if (server.writable) server.write('{"kind":"error"}\n')
    }).finally(() => server.end())
    try { return await untilAbort(work(peer), signal) }
    finally { client.destroy(); server.destroy() }
  }
  const remote = path.startsWith('tls://')
  if (!remote) await privatePath(path)
  const socket = remote ? await networkConnection(path) : createConnection(path)
  const connection = channel(socket)
  try {
    await untilAbort(once(socket, remote ? 'secureConnect' : 'connect'), AbortSignal.any([signal, AbortSignal.timeout(5000)]))
    signal.throwIfAborted()
    if (remote && (!('alpnProtocol' in socket) || socket.alpnProtocol !== 'knowledge/1')) {
      throw new Error('Incompatible knowledge server.')
    }
    return await untilAbort(work(connection), signal)
  } finally { socket.destroy() }
}

// A killed process cannot unlink its socket. Only reclaim our own
// refused endpoint, and recheck its identity after the asynchronous probe.
async function reclaimSocket(path: string) {
  const stat = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!stat) return
  if (!stat.isSocket() || Number(stat.uid) !== process.getuid?.()) throw new Error('Index socket path is occupied.')
  const probe = createConnection(path)
  try {
    await untilAbort(once(probe, 'connect'), AbortSignal.timeout(1500))
    throw new Error('Index socket is already listening.')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw error
  } finally { probe.destroy() }
  const latest = await lstat(path, { bigint: true })
  if (latest.dev !== stat.dev || latest.ino !== stat.ino || latest.ctimeNs !== stat.ctimeNs) {
    throw new Error('Index socket changed during startup.')
  }
  await unlink(path)
}

export async function serveIndex(path: string, handle: (channel: Channel) => Promise<void>) {
  await privatePath(path)
  await reclaimSocket(path)
  const clients = new Set<Socket>()
  const server = createServer(socket => {
    clients.add(socket)
    socket.once('close', () => clients.delete(socket))
    const connection = channel(socket)
    void handle(connection).catch(() => {
      if (!socket.destroyed && socket.writable) socket.write('{"kind":"error"}\n')
    }).finally(() => socket.end())
  })
  server.maxConnections = 128
  server.listen(path)
  await once(server, 'listening')
  return async () => {
    const stopped = once(server, 'close')
    server.close()
    for (const socket of clients) socket.destroy()
    await stopped
  }
}
