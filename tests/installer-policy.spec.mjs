import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { evaluateBuildPolicy } from '../scripts/verify-build-policy.mjs'

describe('repository install approvals', () => {
  it('rejects extra decisions and alternate duplicate headings', () => {
    const valid = readFileSync('pnpm-workspace.yaml', 'utf8')
    expect(evaluateBuildPolicy(valid).ok).toBe(true)
    for (const more of ['  surprise: true', '  other: false', '"allowBuilds": { surprise: true }', 'allowBuilds: {}']) {
      expect(evaluateBuildPolicy(valid + '\n' + more).ok).toBe(false)
    }
  })
})

describe.skipIf(process.platform === 'win32')('profile installer', () => {
  let home, workspace
  const install = (name = 'web') => spawnSync('sh', ['scripts/install-plugin.sh', name, join(home, 'plugin.tgz')], {
    env: { ...process.env, PATH: home + ':' + process.env.PATH, DSH_HOME: home }, encoding: 'utf8',
  })
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'kb-install-policy-'))
    mkdirSync(join(home, 'profiles', 'web'), { recursive: true })
    workspace = join(home, 'profiles', 'web', 'pnpm-workspace.yaml')
    writeFileSync(join(home, 'dsh'), `#!/bin/sh
set -eu
printf ok > "$DSH_HOME/invoked"
profile="$DSH_HOME/profiles/$3"
root="$profile/node_modules/dsh-knowledge"
mkdir -p "$root"
[ -f "$profile/package.json" ] || echo '{"dependencies":{"dsh-knowledge":"file:plugin.tgz"}}' > "$profile/package.json"
cp "$DSH_HOME/package/"* "$root/"
`, { mode: 0o700 })
    mkdirSync(join(home, 'package'))
    writeFileSync(join(home, 'package', 'package.json'), '{"name":"dsh-knowledge","version":"1.0.0","exports":{"./knowledge":"./index.js"}}')
    writeFileSync(join(home, 'package', 'index.js'), 'export default 1')
    writeFileSync(join(home, 'package', 'worker.js'), 'const revision = 2')
    expect(spawnSync('tar', ['-czf', 'plugin.tgz', 'package'], { cwd: home }).status).toBe(0)
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))
  it('checks the reviewed archive digest before changing the profile', () => {
    const run = digest => spawnSync('sh', ['scripts/install-plugin.sh', 'web', join(home, 'plugin.tgz')], {
      env: { ...process.env, PATH: home + ':' + process.env.PATH, DSH_HOME: home, KB_ARCHIVE_SHA256: digest },
    })
    for (const bad of ['', '0'.repeat(64)]) expect(run(bad).status).not.toBe(0)
    expect(existsSync(workspace)).toBe(false)
    expect(existsSync(join(home, 'invoked'))).toBe(false)
    expect(run(createHash('sha256').update(readFileSync(join(home, 'plugin.tgz'))).digest('hex')).status).toBe(0)
  })
  it('keeps other settings, user comments and approved builds across repeat installs', () => {
    writeFileSync(workspace, 'packages:\n  - projects/*\n# custom\nallowBuilds:\n  unrelated: true\n  sharp: true\nnodeLinker: isolated\n')
    const installed = install()
    expect(installed.status).toBe(0)
    expect(installed.stdout).toContain('dsh --profile web')
    const text = readFileSync(workspace, 'utf8')
    expect(text).toContain('projects/*\n# custom')
    expect(text).toContain('unrelated: true')
    expect(text).toContain('nodeLinker: isolated')
    expect(text).toContain('onnxruntime-node: true')
    expect(text.match(/sharp: true/g)).toHaveLength(1)
    expect(install().status).toBe(0)
    expect(readFileSync(workspace, 'utf8')).toBe(text)
  })
  it.each([
    '  "onnxruntime-node@1.30.0": false',
    '  sharp: true\n  sharp@0.34.0: false',
    '  tesseract.js@6: true\n  tesseract.js: false',
  ])('leaves overlapping version policies for manual review (%s)', entry => {
    const original = `allowBuilds:\n${entry}\n`
    writeFileSync(workspace, original)
    expect(install().status).not.toBe(0)
    expect(readFileSync(workspace, 'utf8')).toBe(original)
    expect(existsSync(join(home, 'invoked'))).toBe(false)
  })
  it('rejects an explicit denial, a path traversal and symlinked profile', () => {
    const original = 'allowBuilds:\n  onnxruntime-node: false\n'
    writeFileSync(workspace, original)
    expect(install().status).not.toBe(0)
    expect(readFileSync(workspace, 'utf8')).toBe(original)
    expect(install('../escape').status).not.toBe(0)
    expect(existsSync(join(home, 'escape'))).toBe(false)
    symlinkSync(home, join(home, 'profiles', 'link'))
    expect(install('link').status).not.toBe(0)
    expect(existsSync(join(home, 'invoked'))).toBe(false)
  })
  it('rejects an explicitly empty profile before invoking the CLI', () => {
    const result = install('')
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Invalid DSH profile name')
    expect(existsSync(join(home, 'invoked'))).toBe(false)
    expect(existsSync(join(home, 'profiles', 'knowledge'))).toBe(false)
  })
  it('auto-selects an archive only when the archive argument is absent', () => {
    writeFileSync(join(home, 'dsh-knowledge-old.tgz'), readFileSync(join(home, 'plugin.tgz')))
    const run = (...args) => spawnSync('sh', [resolve('scripts/install-plugin.sh'), 'web', ...args], {
      cwd: home, env: { ...process.env, PATH: home + ':' + process.env.PATH, DSH_HOME: home }, encoding: 'utf8',
    })
    for (const name of ['mistyped-artifact', 'missing.tgz', '']) expect(run(name).status).not.toBe(0)
    expect(existsSync(join(home, 'invoked'))).toBe(false)
    expect(run().status).toBe(0)
    expect(existsSync(join(home, 'invoked'))).toBe(true)
  })
  it('never reports success when the CLI leaves no profile manifest', () => {
    writeFileSync(join(home, 'dsh'), '#!/bin/sh\nexit 0\n')
    const result = install()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('regular profile manifest')
    expect(result.stdout).not.toContain('start it with')
  })
  it.each(['no dependency', 'wrong package', 'missing entry'])('rejects a no-op CLI with %s before enabling bundles', failure => {
    writeFileSync(join(home, 'dsh'), '#!/bin/sh\nexit 0\n')
    const profile = join(home, 'profiles', 'web')
    const root = join(profile, 'node_modules', 'dsh-knowledge')
    mkdirSync(root, { recursive: true })
    const original = failure === 'no dependency' ? '{}' : '{"dependencies":{"dsh-knowledge":"file:plugin.tgz"}}'
    writeFileSync(join(profile, 'package.json'), original)
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      name: failure === 'wrong package' ? 'unrelated' : 'dsh-knowledge', exports: { './knowledge': './index.js' },
    }))
    if (failure !== 'missing entry') writeFileSync(join(root, 'index.js'), '')
    const result = install()
    expect(result.status).not.toBe(0)
    expect(result.stdout).not.toContain('start it with')
    expect(readFileSync(join(profile, 'package.json'), 'utf8')).toBe(original)
  })
  it.each(['index.js', 'worker.js'])('rejects a stale %s in a same-version upgrade', file => {
    expect(install().status).toBe(0)
    writeFileSync(join(home, 'dsh'), '#!/bin/sh\nexit 0\n')
    writeFileSync(join(home, 'profiles', 'web', 'node_modules', 'dsh-knowledge', file), 'const revision = 1')
    const result = install()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('differs from the selected archive: ' + file)
    expect(result.stdout).not.toContain('start it with')
  })
  it('creates a fresh profile with only reviewed build decisions', () => {
    expect(install('new-profile').status).toBe(0)
    const pkg = JSON.parse(readFileSync(join(home, 'profiles', 'new-profile', 'package.json'), 'utf8'))
    expect(pkg.dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-knowledge'])
    const text = readFileSync(join(home, 'profiles', 'new-profile', 'pnpm-workspace.yaml'), 'utf8')
    expect(evaluateBuildPolicy(text).ok).toBe(true)
  })
})


it.skipIf(process.platform === 'win32' || spawnSync('python3', ['-V']).status !== 0)('restores only the pinned tokenizer inventory after local additions and symlink changes', () => {
  const root = mkdtempSync(join(tmpdir(), 'kb-restore-model-'))
  try {
    const script = join(root, 'restore-embedding-model.py')
    writeFileSync(script, readFileSync('scripts/restore-embedding-model.py'))
    const entry = { bytes: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }
    writeFileSync(join(root, 'embedding-generation.json'), JSON.stringify({ version: 1, artifacts: [{ files: { 'tokenizer.json': entry } }] }))
    const src = join(root, 'source'), target = join(root, 'model')
    mkdirSync(src)
    writeFileSync(join(src, 'tokenizer.json'), 'abc')
    const run = (...args) => spawnSync('python3', [script, ...args], { encoding: 'utf8' }).status
    expect(run('restore', target, '--from-directory', src)).toBe(0)
    expect(run('verify', target)).toBe(0)
    writeFileSync(join(target, 'added_tokens.json'), '{}')
    expect(run('verify', target)).not.toBe(0)
    rmSync(join(target, 'added_tokens.json'))
    rmSync(join(target, 'tokenizer.json'))
    symlinkSync(join(src, 'tokenizer.json'), join(target, 'tokenizer.json'))
    expect(run('verify', target)).not.toBe(0)
    expect(run('restore', join(root, 'clean'), '--from-directory', src)).toBe(0)
    expect(run('verify', join(root, 'clean'))).toBe(0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
