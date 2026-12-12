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
// Keep consuming the socket while the peer is waiting for inference. A
// suspended async iterator would observe a disconnect only on the next read.
export function channel(socket: Socket) {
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
  socket.setTimeout(510_000, () => socket.destroy())
  socket.setEncoding('utf8')
  socket.on('data', (data: string) => {
    pending += data
    try {
      let at: number
      while ((at = pending.indexOf('\n')) >= 0) {
        const raw = pending.slice(0, at)
        pending = pending.slice(at + 1)
        const bytes = Buffer.byteLength(raw)
        if (bytes > limit || buffered + bytes > 2 * limit || queue.length >= 128) throw new Error()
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
