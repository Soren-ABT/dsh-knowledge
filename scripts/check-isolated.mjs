#!/usr/bin/env node
// Verify a fresh source snapshot against a trusted, already installed SDK
// workspace without changing the local sibling link or installing dependencies.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const [path, ...rest] = process.argv.slice(2)
assert.ok(path && !rest.length, 'Pass one trusted plugin checkout containing matching node_modules, pnpm-lock.yaml and ../dsh')
const anchor = resolve(path)
const installed = await realpath(join(anchor, 'node_modules'))
const sdk = await realpath(join(anchor, '../dsh'))
const lock = async dir => (await readFile(join(dir, 'pnpm-lock.yaml'), 'utf8')).replaceAll('\r\n', '\n')
if (await lock(root) !== await lock(anchor)) throw new Error('Dependency lock mismatch. Prepare the matching checkout first.')

const temp = await mkdtemp(join(tmpdir(), 'knowledge-check-'))
const cwd = join(temp, 'plugin')
const links = []
async function link(target, name) {
  await symlink(target, name, process.platform === 'win32' ? 'junction' : 'dir')
  links.push(name)
}
function run(...args) {
  console.log('> node ' + args.join(' '))
  execFileSync(process.execPath, args, {
    cwd, stdio: 'inherit',
    env: { ...process.env, DSH_HOME: join(temp, 'home'), DSH_SDK_DIR: sdk, DSH_TELEMETRY_DISABLED: '1',
      NODE_ENV: args[0].includes('vitest') ? 'test' : 'production' },
  })
}

try {
  await mkdir(cwd)
  for (const file of [
    'src', 'tests', 'benchmarks', 'native', 'scripts', '.github/workflows', '.github/ISSUE_TEMPLATE', 'docs/releases', 'docs/mineru-self-hosted.md',
    'docs/architecture.md', 'docs/local-models.md', 'docs/local-runtime-maintenance.md',
    'build.mjs', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'vitest.config.ts',
    'tsconfig.json', 'tsconfig.build.json', 'cordis.patch.yml', 'dsh.plugin.json', 'README.md', 'README.en.md',
    'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'LICENSE',
  ]) {
    await cp(join(root, file), join(cwd, file), {
      recursive: true,
      filter: name => !/^eval-.*\.json$/.test(basename(name)) || name.endsWith('.example.json'),
    })
  }
  await link(sdk, join(temp, 'dsh'))
  await link(installed, join(cwd, 'node_modules'))
  run('scripts/doctor.mjs')
  run('scripts/verify-architecture.mjs')
  run('node_modules/typescript/bin/tsc', '--noEmit')
  run('node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=4', '--reporter=dot')
  run('build.mjs')
  run('scripts/benchmark-retrieval.mjs')
  run('scripts/benchmark-zh-evidence.mjs', 'pilot', '--auto', '--check')
  for (const args of [[], ['--challenge'], ['--workplace'], ['--transfer']]) {
    run('scripts/benchmark-evidence-budget.mjs', ...args, '--native', '--check')
  }
  run('--expose-gc', 'scripts/benchmark-service.mjs', '--check')
  run('--expose-gc', 'scripts/benchmark-panel.mjs', '--bundle')
  run('scripts/smoke-worker-protocol.mjs')
  console.log('Isolated source verification passed')
} finally {
  for (const name of links) await unlink(name)
  await rm(temp, { recursive: true, force: true, maxRetries: 5 })
}
