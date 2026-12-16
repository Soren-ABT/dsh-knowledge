// Generate a minimal build context. Never send a checkout, DSH_HOME,
// credentials, a vendor engine or a host's native modules to the daemon.
import { cp, readFile, writeFile, mkdir, mkdtemp } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
process.chdir(fileURLToPath(new URL('..', import.meta.url)))
const pkg = JSON.parse(await readFile('package.json', 'utf8'))
const dependencies = { ...pkg.dependencies, ...pkg.peerDependencies, '@deepseek-ai/cordis': '4.1.0' }
for (const name of ['storage', 'storage-json', 'storage-domain', 'tools'])
  dependencies['@deepseek-ai/dsh-' + name] = '0.2.2-rc.5'
const target = await mkdtemp('deploy/dist/stage-')
await mkdir(join(target, 'deploy/dist'), { recursive: true })
await cp('deploy/runtime-lock.json', join(target, 'package-lock.json'))
await writeFile(
  join(target, 'package.json'),
  JSON.stringify(
    { name: 'knowledge-standalone', private: true, version: pkg.version, type: 'module', dependencies },
    null,
    2,
  ),
)
for (const file of [
  'LICENSE',
  'lib',
  'deploy/Dockerfile',
  'deploy/dist/portal.js',
  'deploy/index.html',
  ...[
    'backup',
    'server',
    'web',
    'access',
    'net',
    'planner',
    'ready',
    'infrastructure',
    'foreground',
  ].map((f) => 'deploy/' + f + '.mjs'),
  ...['router', 'manager', 'http', 'engine', 'pool', 'weights', 'gpu-handoff'].map(
    (f) => 'deploy/inference/' + f + '.mjs',
  ),
]) {
  await cp(file, join(target, file), { recursive: true, filter: (file) => !file.endsWith('.map') })
}
console.log(target)
