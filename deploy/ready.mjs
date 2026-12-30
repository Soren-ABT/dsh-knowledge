// Check the listener inside its container. Use the configured certificate
// name even when the container's internal listener is addressed by loopback.
import { readFile } from 'node:fs/promises'
import { jsonRequest } from './planner.mjs'
const role = process.argv[2]
if (!['kb', 'web', 'worker', 'router'].includes(role)) throw Error('Unknown role')
const cfg = JSON.parse(await readFile('/etc/dsh/' + role + '.json', 'utf8'))
const port = cfg.port ?? { kb: 8780, web: 8443, worker: 8791, router: 8790 }[role]
const hostname = cfg.healthName ?? (role === 'web' ? new URL(cfg.publicOrigin).hostname : undefined)
if (!hostname) throw Error('Set healthName to the server certificate DNS name')
const data = await jsonRequest(new URL('https://127.0.0.1:' + port + '/healthz'), {
  servername: hostname,
  ...((role === 'web' || role === 'kb') && cfg.publicOrigin && { headers: { host: new URL(cfg.publicOrigin).host } }),
  signal: AbortSignal.timeout(5000),
})
if (
  role === 'worker'
    ? !(data.readyWorkers > 0)
    : role === 'router'
      ? data.status !== 'ok'
      : data.ready !== true
)
  process.exitCode = 1
