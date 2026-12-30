// Generate a minimal build context. Never send a checkout, DSH_HOME,
// credentials, a vendor engine or a host's native modules to the daemon.
import { normalizeReleaseTree } from '../scripts/release-modes.mjs'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { access, cp, readFile, writeFile, mkdir, mkdtemp } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

process.chdir(fileURLToPath(new URL('..', import.meta.url)))
if (!existsSync('deploy/dist/portal.js')) {
  execFileSync(process.execPath, ['deploy/build.mjs'], { stdio: 'inherit' })
}
const pkg = JSON.parse(await readFile('package.json', 'utf8'))
const dshRange = pkg.peerDependencies?.['@deepseek-ai/dsh-tools'] ?? '^0.4.0-rc.2'
const cordisRange = pkg.peerDependencies?.['@deepseek-ai/cordis'] ?? '~4.3.0'
const dependencies = { ...pkg.dependencies, ...pkg.peerDependencies, '@deepseek-ai/cordis': cordisRange }
for (const name of ['storage', 'storage-json', 'storage-domain', 'tools', 'llm']) {
  dependencies['@deepseek-ai/dsh-' + name] = dshRange
}
await mkdir('deploy/dist', { recursive: true })
const target = await mkdtemp('deploy/dist/stage-')
await mkdir(join(target, 'deploy/dist'), { recursive: true })
try {
  await access('deploy/runtime-lock.json')
  await cp('deploy/runtime-lock.json', join(target, 'package-lock.json'))
} catch { /* No pinned runtime lockfile in source tree; container installs from package.json. */ }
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
  'deploy/roles.example.json',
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
await normalizeReleaseTree(target)
console.log(target)
