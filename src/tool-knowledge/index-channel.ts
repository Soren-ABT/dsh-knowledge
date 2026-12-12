import { createConnection, createServer, type Socket } from 'node:net'
import { lstat } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { once } from 'node:events'
import { untilAbort } from '../knowledge/shared-work.js'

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
async function* frames(socket: Socket): AsyncGenerator<unknown> {
  let pending = ''
  socket.setEncoding('utf8')
  for await (const data of socket) {
    pending += data
    for (;;) {
      const end = pending.indexOf('\n')
      if (end > limit || (end < 0 && pending.length > limit)) throw new Error('Index message too large.')
      if (end < 0) break
      const raw = pending.slice(0, end)
      pending = pending.slice(end + 1)
      yield JSON.parse(raw)
    }
  }
}

export function channel(socket: Socket) {
  const stream = frames(socket)
  const end = new AbortController()
  const close = () => end.abort()
  socket.on('error', close).once('close', close).once('end', close)
  socket.setTimeout(510_000, () => socket.destroy())
  return {
    signal: end.signal,
    send(data: unknown) {
      end.signal.throwIfAborted()
      const text = JSON.stringify(data)
      if (Buffer.byteLength(text) > limit || socket.writableLength > limit) throw new Error('Index output limit exceeded.')
      socket.write(text + '\n')
    },
    async read(): Promise<any> {
      const item = await stream.next()
      if (item.done || !item.value || typeof item.value !== 'object') throw new Error('Indexer disconnected.')
      return item.value
    },
  }
}

export type Channel = ReturnType<typeof channel>
export async function exchange<T>(path: string, signal: AbortSignal, work: (connection: Channel) => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  await privatePath(path)
  const socket = createConnection(path)
  const connection = channel(socket)
  try {
    await untilAbort(once(socket, 'connect'), AbortSignal.any([signal, AbortSignal.timeout(5000)]))
    signal.throwIfAborted()
    return await untilAbort(work(connection), signal)
  } finally { socket.destroy() }
}

export async function serveIndex(path: string, handle: (channel: Channel) => Promise<void>) {
  await privatePath(path)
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
