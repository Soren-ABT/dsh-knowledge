#!/usr/bin/env node

import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { npmInvocation } from './npm-cli.mjs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const REQUIRED_FILES = [
  'CHANGELOG.md',
  'LICENSE',
  'README.md',
  'README.en.md',
  'SECURITY.md',
  'pnpm-workspace.yaml',
  'cordis.patch.yml',
  'dsh.plugin.json',
  'package.json',
  'benchmarks/baseline.json',
  'benchmarks/v0.6.0.md',
  'benchmarks/v0.6.0.json',
  'benchmarks/v0.6.1.md',
  'benchmarks/v0.6.1.json',
  'benchmarks/recall-lab/local-retrieval.md',
  'benchmarks/evidence-budget/fixtures.mjs',
  'benchmarks/evidence-budget/challenge.mjs',
  'benchmarks/evidence-budget/workplace.mjs',
  'benchmarks/evidence-budget/transfer.mjs',
  'benchmarks/questions.json',
  'native/vector.rs',
  'native/compact-vector.wat',
  'scripts/build-native-vector.mjs',
  'benchmarks/corpus/manifest.json',
  'scripts/verify-build-policy.mjs',
  'scripts/smoke-mineru-local.mjs',
  'scripts/smoke-linked-profile.mjs',
  'scripts/smoke-hf-local.mjs',
  'docs/mineru-self-hosted.md',
  'docs/local-models.md',
  'docs/local-runtime-maintenance.md',
  'docs/architecture.md',
  'scripts/benchmark-fixture.mjs',
  'lib/index.js',
  'lib/knowledge/index.js',
  'lib/knowledge/lexical-worker.mjs',
  'lib/knowledge/sqlite-checkpoint.mjs',
  'lib/knowledge/local-tokenizer-worker.mjs',
  'lib/knowledge/mineru-deployment.mjs',
  'lib/knowledge/mineru-device.py',
  'lib/knowledge/embed-process.mjs',
  'lib/knowledge/rerank-process.mjs',
  'lib/knowledge/graph-process.mjs',
  'lib/knowledge/ocr-process.mjs',
  'lib/knowledge/pdf-parse-worker.mjs',
  'lib/knowledge/source-page-worker.mjs',
  'lib/tool-knowledge/index.js',
  'lib/client.js',
  'lib/client.models.js',
  'lib/client.models.js.map',
  'benchmarks/robustness.json',
]
// `docs/issues/` and `docs/images/` are working notes and retired local assets:
// the first is git-ignored, the second is unreferenced, and neither has any
// reason to reach a consumer. Listing them here means a later change to the
// `files` allowlist cannot publish them by accident.
const FORBIDDEN_PREFIXES = ['src/', 'tests/', 'node_modules/', '.git/', '.github/', 'docs/superpowers/', 'docs/issues/', 'docs/images/',
  'benchmarks/adaptive-retrieval/', 'benchmarks/grounding/', 'validation/', 'eval/']
const FORBIDDEN_FILES = ['lib/knowledge/embed-worker.mjs', 'lib/knowledge/embed-worker.mjs.map', 'lib/knowledge/ocr-worker.mjs', 'lib/knowledge/ocr-worker.mjs.map']

function exportedPaths(exportsValue) {
  if (typeof exportsValue === 'string') return [exportsValue]
  if (exportsValue === null || typeof exportsValue !== 'object') return []
  return Object.values(exportsValue).flatMap(exportedPaths)
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function main() {
  const pkg = JSON.parse(await readFile('package.json', 'utf8'))
  const manifest = JSON.parse(await readFile('dsh.plugin.json', 'utf8'))
  const errors = []
  // Linked roots only receive host resolution for declared peers (#104).
  // Keep npm from installing private copies of Cordis and the host services.
  for (const name of ['zod', '@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-storage-domain']) {
    if (!pkg.peerDependencies?.[name]) errors.push(`host-provided runtime import ${name} must be declared as a peer dependency`)
    if (pkg.dependencies?.[name] || pkg.optionalDependencies?.[name]) errors.push(`bundled host dependency: ${name}`)
    if (!pkg.peerDependenciesMeta?.[name]?.optional) errors.push(`auto-installing host peer: ${name}`)
  }
  if (pkg.version !== manifest.version) errors.push(`manifest version ${manifest.version} differs from package version ${pkg.version}`)
  for (const path of new Set([pkg.main, pkg.types, ...exportedPaths(pkg.exports)])) {
    if (typeof path !== 'string') continue
    const normalized = path.replace(/^\.\//, '')
    if (!(await exists(normalized))) errors.push(`declared package path is missing: ${path}`)
  }
  await import(`${pathToFileURL(resolve(pkg.main)).href}?verify=${Date.now()}`)

  const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-pack-'))
  try {
    const [npmCommand, npmArgs] = npmInvocation([
      'pack', '--json', '--ignore-scripts', '--pack-destination', root, '--cache', join(root, 'npm-cache'),
    ])
    const packed = spawnSync(npmCommand, npmArgs, {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
    if (packed.error !== undefined) throw packed.error
    if (packed.status !== 0) throw new Error(packed.stderr.trim() || `npm pack exited ${packed.status}`)
    const report = JSON.parse(packed.stdout)
    const entry = report[0]
    if (entry?.name !== pkg.name || entry?.version !== pkg.version) errors.push('npm pack metadata differs from package.json')
    const files = new Set((entry?.files ?? []).map(file => String(file.path).replaceAll('\\', '/')))
    for (const path of REQUIRED_FILES) if (!files.has(path)) errors.push(`packed artifact is missing ${path}`)
    for (const path of files) {
      if (FORBIDDEN_PREFIXES.some(prefix => path.startsWith(prefix)) ||
          /\.(?:node|dll|pdb|onnx(?:_data(?:_\d+)?|\.data)?|safetensors|gguf|sqlite3?|db|log|pyc)(?:-wal|-shm)?$/iu.test(path) ||
          /(?:^|\/)tokenizer(?:_config)?\.json$/iu.test(path) ||
          /(?:^|\/)(?:\.npmrc|\.env(?:\.[^/]*)?|\.vector-build-[^/]*)(?:\/|$)/iu.test(path)) {
        errors.push(`packed artifact exposes forbidden path ${path}`)
      }
      if (FORBIDDEN_FILES.includes(path)) errors.push(`packed artifact exposes obsolete runtime ${path}`)
      if (path.endsWith('.tgz')) errors.push(`packed artifact contains nested tarball ${path}`)
      // A real evaluation set is built from private study material, so only the
      // templates may ship. Keeping one in `scripts/` (which is in `files`) was a
      // repeatable privacy regression — see the 0.2.12 changelog entry.
      if (/^scripts\/eval-.*\.json$/.test(path) && !path.endsWith('.example.json')) {
        errors.push(`packed artifact exposes a non-example eval set ${path}`)
      }
    }
    if (!files.has(`docs/releases/v${pkg.version}.md`)) errors.push(`packed artifact is missing docs/releases/v${pkg.version}.md`)
    // The benchmark ships with its index but the gate only required the index:
    // dropping the corpus documents would have stayed green while the shipped
    // benchmark (and any corpus claim) silently broke.
    const manifest = JSON.parse(await readFile('benchmarks/corpus/manifest.json', 'utf8'))
    for (const entry of manifest.documents ?? []) {
      if (typeof entry?.file !== 'string') continue
      if (!files.has(`benchmarks/corpus/${entry.file}`)) errors.push(`packed artifact is missing corpus document benchmarks/corpus/${entry.file}`)
    }
    // README.md links SECURITY.md; a published package that omits it dangles.
    // `scripts/verify-build-policy.mjs` ships and reads pnpm-workspace.yaml, so a
    // tarball without that file contains a script that cannot run.
    for (const referenced of ['SECURITY.md', 'pnpm-workspace.yaml']) {
      if (!files.has(referenced)) errors.push(`packed artifact is missing ${referenced}, which the package references`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }

  const workspace = resolve('.').replaceAll('\\', '/')
  // Derive the emitted bundles from build.mjs instead of listing four by hand: a
  // new companion bundle used to be outside this check the day it was added. The
  // assertion below fails loudly if the parse stops finding the entries.
  const buildSource = await readFile('build.mjs', 'utf8')
  const emitted = [...buildSource.matchAll(/\['src\/([^']+)',\s*'([^']+)'\]/g)].map(match => match[2])
  if (emitted.length < 7) errors.push(`build.mjs parse found ${emitted.length} host entries; expected at least 7`)
  for (const path of [...emitted.map(file => `${file}.map`), 'lib/client.js.map', 'lib/client.models.js.map']) {
    const map = await readFile(path, 'utf8')
    const content = map.replaceAll('\\', '/')
    const { sources, sourcesContent } = JSON.parse(map)
    if (process.env.NODE_ENV !== 'development' && sourcesContent?.some(Boolean)) {
      errors.push(`${path} embeds original sources in a production package`)
    }
    for (const file of sources) {
      const source = file.replaceAll('\\', '/')
      if (/(?:^|\/)node_modules\/(?:@huggingface\/(?:tokenizers|transformers)|onnxruntime-(?:node|web))\//.test(source)) {
        errors.push(path + ' inlines a model runtime that should remain external: ' + source)
      }
      if (/^(?:file:|[A-Za-z]:|\/)/.test(source) ||
          (/\/vendor\/(cosmokit|schemastery)\//.test(source) && !source.startsWith('dsh/vendor/'))) {
        errors.push(`${path} contains a machine-specific source path`)
      }
    }
    if (content.includes(workspace)) errors.push(`${path} contains the build machine workspace path`)
    if (/\/home\/runner\/|\/Users\/runner\//.test(content)) {
      errors.push(`${path} contains a CI runner absolute path`)
    }
  }
  if (errors.length > 0) throw new Error(errors.join('\n'))
  console.log(`packed artifact verified for ${pkg.name}@${pkg.version}`)
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
