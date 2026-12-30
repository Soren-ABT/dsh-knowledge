#!/usr/bin/env node
// Cross-platform (bash/cmd/PowerShell-safe) runner for standalone deploy and inference tests.
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const dirs = [
  'deploy/tests',
  'deploy/inference/test',
  'deploy/packaging/test',
]

const files = []
for (const dir of dirs) {
  const full = join(root, dir)
  if (!existsSync(full)) continue
  for (const name of readdirSync(full).sort()) {
    if (name.endsWith('.test.mjs')) files.push(join(dir, name))
  }
}

if (!files.length) {
  console.error('No server test files found.')
  process.exit(1)
}

if (!existsSync(join(root, 'deploy/dist/portal.js'))) {
  const buildResult = spawnSync(process.execPath, ['deploy/build.mjs'], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, CUDA_VISIBLE_DEVICES: '' },
  })
  if (buildResult.status !== 0) process.exit(buildResult.status ?? 1)
}

const result = spawnSync(process.execPath, ['--test', ...files], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, CUDA_VISIBLE_DEVICES: '' },
})
process.exit(result.status ?? 1)
