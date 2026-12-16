// Launch one existing, isolated Harness with its paired bridge configuration.
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { configure } from './infrastructure.mjs'
const cfg = JSON.parse(await readFile(process.argv[2], 'utf8'))
if (
  !cfg.home ||
  !cfg.workspace ||
  !cfg.infrastructureFile ||
  !cfg.cli ||
  !Number.isInteger(cfg.port) ||
  cfg.port < 1 ||
  cfg.port > 65535
)
  throw Error('Invalid Harness configuration')
const env = await configure(cfg, 'chat')
for (const value of Object.values(env)) if (!value) throw Error('Incomplete chat configuration')
const origin = new URL(env.DSH_KNOWLEDGE_PUBLIC_ORIGIN)
if (origin.protocol !== 'https:') throw Error('Use HTTPS for the gateway')
const child = spawn(
  process.execPath,
  [
    resolve(cfg.cli),
    '--profile',
    'web',
    '--no-open',
    '--port',
    String(cfg.port),
    '--public-url',
    origin.origin,
    '--trusted-host',
    origin.host,
  ],
  {
    cwd: resolve(cfg.workspace),
    stdio: 'inherit',
    env: { ...process.env, ...env, DSH_HOME: resolve(cfg.home) },
  },
)
for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => child.kill(event))
child.on('exit', (code) => {
  process.exitCode = code ?? 1
})
