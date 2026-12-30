import test from 'node:test'
import { basename, dirname } from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { checkReleaseArchive } from '../../scripts/release-modes.mjs'

test('native archive ships readable code, hardened Dockerfile/Compose, and aligned DSH 0.4 pins', async () => {
  const archive = execFileSync(process.execPath, ['deploy/pack-server.mjs'], { encoding: 'utf8' }).trim()
  const entries = checkReleaseArchive(archive)
  assert.ok(entries.some(row => row.endsWith('/lib/')))
  assert.ok(entries.some(row => row.endsWith('/deploy/server.mjs')))
  const guide = await readFile('deploy/README.md', 'utf8')
  const examples = Array.from(guide.matchAll(/\]\(([\w./-]+\.example\.json)\)/g), match => match[1])
  for (const path of [
    ...examples,
    'roles.example.json',
    'compose.yaml',
    'chat.patch.yml',
    'README.md',
    'SERVER.md',
    'BACKUP.md',
    'RESEARCH.md',
    'inference/README.md',
    'inference/FOREGROUND.md',
    'packaging/README.md',
    'packaging/install.mjs',
    'packaging/inventory.example.json',
    'packaging/release.example.json',
  ]) {
    assert.ok(entries.some(row => row.endsWith('/deploy/' + path)), 'Missing ' + path)
  }

  // Audit Fix #7: Dockerfile sets root:root ownership on /app and removes --ignore-scripts contradiction.
  const dockerfile = await readFile('deploy/Dockerfile', 'utf8')
  for (const line of dockerfile.split('\n').filter(line => line.startsWith('COPY '))) {
    assert.match(line, /^COPY --chown=root:root /)
  }
  assert.doesNotMatch(dockerfile, /--ignore-scripts/)
  assert.match(dockerfile, /ONNXRUNTIME_NODE_INSTALL_CUDA=skip/)

  // Audit Fix #7: compose.yaml hardens containers and mounts /run/dsh-inference-gpus on kb.
  const compose = await readFile('deploy/compose.yaml', 'utf8')
  assert.match(compose, /no-new-privileges:true/)
  assert.match(compose, /cap_drop:\s*\n\s*-\s*ALL/)
  const kbBlock = compose.split(/\n  web:/)[0]
  assert.match(kbBlock, /\/run\/dsh-inference-gpus:\/run\/dsh-inference-gpus/)

  // Audit Fix #8: staged package.json aligns with DSH 0.4.0-rc.2 (no hardcoded 0.2.2-rc.5 pins).
  const rootPkg = JSON.parse(await readFile('package.json', 'utf8'))
  const { version } = rootPkg
  const stagedPkg = JSON.parse(
    execFileSync('tar', ['-xOzf', './' + basename(archive), 'dsh-knowledge-server-' + version + '/package.json'], { cwd: dirname(archive) }).toString(),
  )
  assert.equal(stagedPkg.dependencies['@deepseek-ai/dsh-tools'], rootPkg.peerDependencies['@deepseek-ai/dsh-tools'])
  assert.equal(stagedPkg.dependencies['@deepseek-ai/dsh-llm'], rootPkg.peerDependencies['@deepseek-ai/dsh-tools'])
  assert.doesNotMatch(JSON.stringify(stagedPkg), /0\.2\.2-rc\.5/)

  const roles = execFileSync('tar', ['-xOzf', './' + basename(archive), 'dsh-knowledge-server-' + version + '/deploy/roles.example.json'], { cwd: dirname(archive) })
  assert.deepEqual(JSON.parse(roles.toString()), JSON.parse(await readFile('deploy/roles.example.json', 'utf8')))

  // Audit Fix #8: pack-chat.mjs builds a clean bridge tarball aligned with upstream peerDependencies.
  const chatArchive = execFileSync(process.execPath, ['deploy/pack-chat.mjs'], { encoding: 'utf8' }).trim()
  const chatPkg = JSON.parse(
    execFileSync('tar', ['-xOzf', './' + basename(chatArchive), 'package/package.json'], { cwd: dirname(chatArchive) }).toString(),
  )
  assert.equal(chatPkg.peerDependencies['@deepseek-ai/dsh-tools'], rootPkg.peerDependencies['@deepseek-ai/dsh-tools'])
  assert.doesNotMatch(JSON.stringify(chatPkg), /0\.2\.2-rc\.5/)

  // Supplying an explicit DSH tools semver range aligns all present @deepseek-ai/dsh-* peers.
  const customRange = '^0.9.0-test.1'
  const customChatArchive = execFileSync(process.execPath, ['deploy/pack-chat.mjs', customRange], { encoding: 'utf8' }).trim()
  const customChatPkg = JSON.parse(
    execFileSync('tar', ['-xOzf', './' + basename(customChatArchive), 'package/package.json'], { cwd: dirname(customChatArchive) }).toString(),
  )
  assert.equal(customChatPkg.peerDependencies['@deepseek-ai/dsh-tools'], customRange)
  assert.equal(customChatPkg.peerDependencies['@deepseek-ai/dsh-storage-domain'], customRange)

  // Verify deploy docs and release example reference upstream repo/version with no broken proxmox links.
  for (const docPath of ['deploy/README.md', 'deploy/inference/README.md', 'deploy/packaging/release.example.json']) {
    const text = await readFile(docPath, 'utf8')
    assert.doesNotMatch(text, /averyjohnkucan-arch/i, `${docPath} must not reference fork repository`)
    assert.doesNotMatch(text, /3\.0\.0-rc\.2/, `${docPath} must not reference fork 3.0.0-rc.2 release`)
    assert.doesNotMatch(text, /docs\/proxmox\//, `${docPath} must not contain broken docs/proxmox links`)
  }
})
