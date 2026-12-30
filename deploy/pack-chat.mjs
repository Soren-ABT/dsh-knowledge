// Use the same package ID as the standard plugin. The web module loader and
// the compiled client agree on that ID. This distribution omits KB workers.
import { normalizeReleaseTree, checkReleaseArchive } from '../scripts/release-modes.mjs'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { npmInvocation } from '../scripts/npm-cli.mjs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'

process.chdir(fileURLToPath(new URL('..', import.meta.url)))
const rootPkg = JSON.parse(await readFile('package.json', 'utf8'))
const defaultToolsVersion = rootPkg.peerDependencies?.['@deepseek-ai/dsh-tools'] ?? '^0.4.0-rc.2'
const toolsVersion = process.argv[2] ?? defaultToolsVersion
if (!/^[~^]?\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(toolsVersion)) {
  throw Error('Expected a valid Harness tools semver range')
}
const root = resolve('deploy/dist/chat')
await mkdir(root, { recursive: true })
const temp = await mkdtemp(join(root, 'source-'))
try {
  const { name, version, description, license, engines, peerDependencies, peerDependenciesMeta, dsh } = rootPkg
  const alignedPeers = { ...peerDependencies, '@deepseek-ai/dsh-tools': toolsVersion }
  if (process.argv[2] !== undefined) {
    for (const peer of ['@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-storage-domain']) {
      if (peer in alignedPeers) alignedPeers[peer] = toolsVersion
    }
  }
  const pkg = {
    name,
    version: version + '-bridge.1',
    description,
    license,
    engines,
    type: 'module',
    dsh,
    main: 'lib/index.js',
    exports: {
      '.': './lib/index.js',
      './bridge': './lib/bridge.js',
      './client': './lib/client.js',
      './cordis.patch.yml': './cordis.patch.yml',
      './package.json': './package.json',
    },
    peerDependencies: alignedPeers,
    peerDependenciesMeta,
  }
  await Promise.all(
    ['lib/bridge.js', 'lib/client.js', 'lib/index.js', 'LICENSE'].map((path) =>
      cp(path, join(temp, path)),
    ),
  )
  await cp('deploy/chat.patch.yml', join(temp, 'cordis.patch.yml'))
  await writeFile(join(temp, 'package.json'), JSON.stringify(pkg, null, 2))
  await normalizeReleaseTree(temp)
  const [command, args] = npmInvocation(['pack', '--ignore-scripts', '--pack-destination', '..', '--silent'])
  const packed = spawnSync(command, args, { cwd: temp, encoding: 'utf8' })
  if (packed.status !== 0) throw Error(packed.stderr || 'Could not package chat')
  const archive = join(root, packed.stdout.trim())
  await normalizeReleaseTree(archive)
  checkReleaseArchive(archive)
  console.log(archive)
} finally {
  await rm(temp, { recursive: true, force: true })
}
