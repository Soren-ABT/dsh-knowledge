// Build a native server archive from the same allowlist and lockfile as Docker.
// Keep the host's node_modules and any local data outside the release.
import { normalizeReleaseTree, checkReleaseArchive } from '../scripts/release-modes.mjs'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('../', import.meta.url)))
const { version } = JSON.parse(await readFile('package.json', 'utf8'))
const name = `dsh-knowledge-server-${version}`
const dist = resolve('deploy/dist')
await mkdir(dist, { recursive: true })
const scratch = await mkdtemp(join(dist, 'native-'))
try {
  const stage = resolve(execFileSync(process.execPath, ['deploy/stage.mjs'], { encoding: 'utf8' }).trim())
  if (dirname(stage) !== dist || !basename(stage).startsWith('stage-')) throw Error('Unexpected stage path')
  const root = join(scratch, name)
  await rename(stage, root)
  await cp('deploy/SERVER.md', join(root, 'README.md'))
  for (const path of [
    'README.md', 'SERVER.md', 'BACKUP.md', 'RESEARCH.md',
    'demo.mjs', 'demo-pdfs.mjs', 'chat.mjs', 'compose.yaml', 'chat.patch.yml', 'kb.example.json', 'kb.shared.example.json',
    'chat.example.json', 'web.example.json', 'directory.example.json', 'infrastructure.example.json',
    'inference/README.md', 'inference/FOREGROUND.md',
    'inference/router.example.json', 'inference/manager.example.json', 'inference/foreground.example.json',
    'packaging/README.md', 'packaging/install.mjs', 'packaging/inventory.example.json', 'packaging/release.example.json',
  ]) {
    const dest = join(root, 'deploy', path)
    await mkdir(dirname(dest), { recursive: true })
    await cp(join('deploy', path), dest)
  }
  await normalizeReleaseTree(root)
  const archive = name + '.tar.gz'
  execFileSync('tar', ['-czf', archive, name], { cwd: scratch })
  await normalizeReleaseTree(join(scratch, archive))
  checkReleaseArchive(join(scratch, archive))
  await rename(join(scratch, archive), join(dist, archive))
  console.log(join(dist, archive))
} finally {
  await rm(scratch, { recursive: true, force: true })
}
