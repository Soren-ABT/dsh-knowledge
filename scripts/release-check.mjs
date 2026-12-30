#!/usr/bin/env node

import { spawnSync } from 'node:child_process'

function executable(name) {
  return process.platform === 'win32' && (name === 'npm' || name === 'pnpm') ? `${name}.cmd` : name
}

function run(command, args) {
  console.log(`\n> ${command} ${args.join(' ')}`)
  const useNpmCli = command === 'npm' && process.env.npm_execpath !== undefined
  const target = useNpmCli ? process.execPath : executable(command)
  const targetArgs = useNpmCli ? [process.env.npm_execpath, ...args] : args
  const result = spawnSync(target, targetArgs, {
    stdio: 'inherit',
    shell: process.platform === 'win32' && !useNpmCli && (command === 'npm' || command === 'pnpm'),
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited ${result.status}`)
}

try {
  const releaseArguments = process.argv.slice(2)
  run('node', ['scripts/verify-build-policy.mjs', '--self-test'])
  run('node', ['scripts/verify-build-policy.mjs'])
  run('node', ['scripts/doctor.mjs'])
  run('node', ['scripts/verify-architecture.mjs'])
  run('node', ['scripts/verify-release.mjs', '--self-test'])
  run('node', ['scripts/verify-release.mjs', ...releaseArguments])
  run('node', ['scripts/audit-production.mjs', '--self-test'])
  run('node', ['scripts/audit-production.mjs'])
  run('npm', ['run', 'typecheck'])
  run('npm', ['test'])
  run('npm', ['run', 'build'])
  // Use the same production build for every smoke and the artifact check.
  run('node', ['scripts/benchmark-retrieval.mjs'])
  run('node', ['scripts/benchmark-zh-evidence.mjs', 'pilot', '--auto', '--check'])
  run('npm', ['run', 'benchmark:budget'])
  run('node', ['scripts/benchmark-vector-memory.mjs'])
  run('node', ['scripts/benchmark-vector-scale.mjs', '--rows', '10000', '--dimensions', '64', '--queries', '6', '--check'])
  run('node', ['--expose-gc', 'scripts/benchmark-service.mjs', '--check'])
  run('node', ['--expose-gc', 'scripts/benchmark-panel.mjs', '--bundle'])
  run('npm', ['run', 'verify:package'])
  // Bundles must not merely be present in the tarball: they must load and answer.
  run('node', ['scripts/smoke-worker-protocol.mjs'])
  const status = spawnSync(executable('git'), ['status', '--porcelain'], { encoding: 'utf8' })
  if (status.error !== undefined) throw status.error
  if (status.status !== 0) throw new Error('git status failed')
  if (status.stdout.trim() !== '') throw new Error(`release requires a clean working tree:\n${status.stdout.trimEnd()}`)
  console.log('\nrelease preflight passed; no tag, push, GitHub action, or npm publish was performed')
} catch (error) {
  console.error(`\nrelease preflight failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
