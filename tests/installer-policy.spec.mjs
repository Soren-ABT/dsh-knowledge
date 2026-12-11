import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync } from 'node:fs'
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
    writeFileSync(join(home, 'dsh'), '#!/bin/sh\nprintf ok > "$DSH_HOME/invoked"\n', { mode: 0o700 })
    writeFileSync(join(home, 'plugin.tgz'), '')
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))
  it('keeps other settings, user comments and approved builds across repeat installs', () => {
    writeFileSync(workspace, 'packages:\n  - projects/*\n# custom\nallowBuilds:\n  unrelated: true\n  sharp: true\nnodeLinker: isolated\n')
    expect(install().status).toBe(0)
    const text = readFileSync(workspace, 'utf8')
    expect(text).toContain('projects/*\n# custom')
    expect(text).toContain('unrelated: true')
    expect(text).toContain('nodeLinker: isolated')
    expect(text).toContain('onnxruntime-node: true')
    expect(text.match(/sharp: true/g)).toHaveLength(1)
    expect(install().status).toBe(0)
    expect(readFileSync(workspace, 'utf8')).toBe(text)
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
  it('auto-selects an archive only when the archive argument is absent', () => {
    writeFileSync(join(home, 'dsh-knowledge-old.tgz'), '')
    const run = (...args) => spawnSync('sh', [resolve('scripts/install-plugin.sh'), 'web', ...args], {
      cwd: home, env: { ...process.env, PATH: home + ':' + process.env.PATH, DSH_HOME: home }, encoding: 'utf8',
    })
    for (const name of ['mistyped-artifact', 'missing.tgz', '']) expect(run(name).status).not.toBe(0)
    expect(existsSync(join(home, 'invoked'))).toBe(false)
    expect(run().status).toBe(0)
    expect(existsSync(join(home, 'invoked'))).toBe(true)
  })
  it('creates a fresh profile with only reviewed build decisions', () => {
    expect(install('new-profile').status).toBe(0)
    const text = readFileSync(join(home, 'profiles', 'new-profile', 'pnpm-workspace.yaml'), 'utf8')
    expect(evaluateBuildPolicy(text).ok).toBe(true)
  })
})
