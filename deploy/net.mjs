import { readFile } from 'node:fs/promises'
import { once } from 'node:events'
export async function certificate(config) {
  if (!config?.certFile || !config.keyFile) throw new Error('Certificate and key files required')
  const [cert, key] = await Promise.all([readFile(config.certFile), readFile(config.keyFile)])
  return { cert, key, minVersion: 'TLSv1.3' }
}
export async function listen(server, host, port) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port')
  const clients = new Set()
  server.on('connection', (socket) => {
    clients.add(socket)
    socket.once('close', () => clients.delete(socket))
  })
  server.listen(port, host)
  await once(server, 'listening')
  return async () => {
    const done = once(server, 'close')
    server.close()
    for (const socket of clients) socket.destroy()
    await done
  }
}
