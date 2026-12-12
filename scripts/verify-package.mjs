#!/usr/bin/env node

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { absoluteSource, disallowedArtifact, portableBundle } from './artifact-paths.mjs'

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
  'benchmarks/questions.json',
  'benchmarks/corpus/manifest.json',
  'scripts/verify-build-policy.mjs',
  'scripts/artifact-paths.mjs',
  'scripts/benchmark-hardware.mjs',
  'scripts/verify-corpus.mjs',
  'scripts/compare-hardware.py',
  'scripts/build-if-source.mjs',
  'scripts/smoke-mineru-local.mjs',
  'scripts/smoke-cuda-embedding.py',
  'scripts/check-guides.mjs',
  'scripts/cli-entry.mjs',
  'shared/quantity-boundaries.mjs',
  'scripts/evidence-recall.mjs',
  'scripts/eval-options.mjs',
  'docs/mineru-self-hosted.md',
  'docs/architecture.md',
  'docs/it-runbook.md',
  'docs/search-guide.md',
  'docs/retrieval-controls.md',
  'lib/index.js',
  'lib/bridge.js',
  'lib/types/bridge.d.ts',
  'lib/knowledge/index.js',
  'lib/knowledge/mineru-deployment.mjs',
  'lib/knowledge/embed-process.mjs',
  'lib/knowledge/rerank-process.mjs',
  'scripts/embedding-generation.json', 'scripts/embedding-runtime-requirements.txt', 'scripts/restore-embedding-model.py',
  'lib/knowledge/pdf-parse-worker.mjs',
  'lib/knowledge/citation-pdf-worker.mjs',
  'lib/knowledge/grep-worker.mjs',
  'lib/knowledge/lexical-worker.mjs',
  'lib/knowledge/sqlite-checkpoint.mjs',
  'lib/knowledge/vector-sql.mjs',
  'lib/runtime/ad/check_access.py',
  'lib/runtime/embed/ov_embed.py',
  'lib/runtime/embed/ov_adapter.py',
  'lib/runtime/embed/cuda_embed.py',
  'lib/runtime/embed/cuda_qwen.py',
  'lib/runtime/ocr3/release.json',
  'lib/runtime/ocr3/bootstrap.json',
  'lib/tool-knowledge/index.js',
  'lib/client.js',
]
// `docs/issues/` and `docs/images/` are working notes and retired local assets:
// the first is git-ignored, the second is unreferenced, and neither has any
// reason to reach a consumer. Listing them here means a later change to the
// `files` allowlist cannot publish them by accident.
const FORBIDDEN_PREFIXES = ['src/', 'tests/', 'node_modules/', '.git/', '.github/', 'docs/superpowers/', 'docs/issues/', 'docs/images/']
const bundles = REQUIRED_FILES.filter(file => file.startsWith('lib/') && /\.m?js$/.test(file))
const allowed = new Set([...REQUIRED_FILES, ...bundles.map(file => `${file}.map`)])

function executable(name) {
  return process.platform === 'win32' ? `${name}.cmd` : name
}

/** `pack` is an npm surface: pnpm rejects `--ignore-scripts` and `--cache`, so a
 *  process started from a pnpm lifecycle script (`pnpm run verify:package`)
 *  cannot reuse its `npm_execpath`. Fall back to the real npm CLI there instead
 *  of failing the gate with "Unknown options" after the whole suite has run. */
function npmInvocation(args) {
  const execpath = process.env.npm_execpath
  if (execpath !== undefined && !/^pnpm/i.test(basename(execpath))) return [process.execPath, [execpath, ...args]]
  return [executable('npm'), args]
}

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
  const args = process.argv.slice(2)
  const output = args[1]
  if (args.length && (args.length !== 2 || args[0] !== '--output' || !output?.endsWith('.tgz'))) {
    throw new Error('Usage: node scripts/verify-package.mjs [--output new-archive.tgz]')
  }
  let archive
  const pkg = JSON.parse(await readFile('package.json', 'utf8'))
  const manifest = JSON.parse(await readFile('dsh.plugin.json', 'utf8'))
  const errors = []
  // zod is externalized by build.mjs and resolved from the DSH host at runtime.
  // A devDependency alone hides a missing peer contract in source checkouts.
  if (!pkg.peerDependencies?.zod) errors.push('host-provided runtime import zod must be declared as a peer dependency')
  if (pkg.version !== manifest.version) errors.push(`manifest version ${manifest.version} differs from package version ${pkg.version}`)
  const exported = new Set([pkg.main, pkg.types, ...exportedPaths(pkg.exports)])
  for (const path of pkg.files) {
    if (!/^(?:scripts|benchmarks|shared|docs)(?:\/|$)/.test(path)) continue
    if (!/^(?:scripts|benchmarks|shared|docs)\/[\w./+~-]+\.\w+$/.test(path)) errors.push(`select each documentation, script and benchmark file explicitly: ${path}`)
    else allowed.add(path)
  }
  for (const path of exported) {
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
      shell: process.platform === 'win32' && npmCommand.endsWith('.cmd'),
    })
    if (packed.error !== undefined) throw packed.error
    if (packed.status !== 0) throw new Error(packed.stderr.trim() || `npm pack exited ${packed.status}`)
    const report = JSON.parse(packed.stdout)
    const entry = report[0]
    if (output) {
      archive = await readFile(join(root, basename(entry.filename)))
      if (entry.integrity !== 'sha512-' + createHash('sha512').update(archive).digest('base64')) {
        throw new Error('Packed archive does not match the npm integrity report')
      }
    }
    if (entry?.name !== pkg.name || entry?.version !== pkg.version) errors.push('npm pack metadata differs from package.json')
    const files = new Set((entry?.files ?? []).map(file => String(file.path).replaceAll('\\', '/')))
    for (const path of allowed) if (!files.has(path)) errors.push(`packed artifact is missing ${path}`)
    for (const path of exported) {
      if (typeof path === 'string' && !files.has(path.replace(/^\.\//, ''))) errors.push(`packed artifact omits declared export ${path}`)
    }
    // Declaration-only emit does not copy handwritten .d.mts inputs.
    // Validate every relative dependency against the packed inventory.
    const { default: ts } = await import('typescript')
    for (const path of files) {
      if (path.endsWith('.md')) {
        const markdown = (await readFile(path, 'utf8')).replace(/`[^`\n]*`/g, '')
        for (const [, target] of markdown.matchAll(/\[[^\]]+\]\(([^) ]+)\)/g)) {
          if (/^(?:[a-z]+:|#)/i.test(target)) continue
          const relative = posix.join(posix.dirname(path), target.split(/[?#]/)[0])
          if (!files.has(relative)) errors.push(`${path} links to missing packed file ${relative}`)
        }
      }
      if (path.startsWith('lib/types/') && path.endsWith('.d.ts')) {
        const { importedFiles } = ts.preProcessFile(await readFile(path, 'utf8'))
        for (const { fileName } of importedFiles) {
          if (!fileName.startsWith('.')) continue
          const ref = posix.join(posix.dirname(path), fileName).replace(/\.([mc]?)js$/, '.d.$1ts')
          if (!files.has(ref)) errors.push(`${path} references missing packed declaration ${ref}`)
        }
      }
      if (FORBIDDEN_PREFIXES.some(prefix => path.startsWith(prefix))) errors.push(`packed artifact exposes forbidden path ${path}`)
      if (disallowedArtifact(path, allowed)) errors.push(`packed artifact exposes unexpected output ${path}`)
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
  for (const path of bundles) {
    const [js, data] = await Promise.all([readFile(path, 'utf8'), readFile(path + '.map', 'utf8')])
    const map = JSON.parse(data)
    if (!Array.isArray(map.sources) || map.sources.some(absoluteSource) || (map.sourceRoot && absoluteSource(map.sourceRoot))) {
      errors.push(`${path}.map contains an absolute source path`)
    }
    if (portableBundle(js) !== js) errors.push(`${path} contains an absolute module path`)
    for (const [file, source] of [[path, js], [path + '.map', data]]) {
      const content = source.replace(/\\+/g, '/')
      if (content.includes(workspace) || /\/home\/runner\/|\/Users\/runner\//.test(content)) {
        errors.push(`${file} contains the build machine workspace path`)
      }
    }
  }
  if (errors.length > 0) throw new Error(errors.join('\n'))
  if (output) {
    // Never let a failed or repeated build select a pre-existing artifact.
    await writeFile(output, archive, { flag: 'wx' })
    console.log(createHash('sha256').update(archive).digest('hex'))
    return
  }
  console.log(`packed artifact verified for ${pkg.name}@${pkg.version}`)
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
