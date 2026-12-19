/**
 * Build for dsh-knowledge: three host plugins + one browser client bundle.
 *
 * Host entries compile TypeScript to ESM and keep `@deepseek-ai/*`, `zod`,
 * and the document parsers external — the profile's healed node_modules
 * provides them at runtime (schemastery stays bundled because the Loader
 * validates Config against it).
 *
 * The client bundle is a factory-form classic script: it calls
 * `window.__ModuleLoader__.load({ id, factory })` and resolves externals
 * through the injected `require` (the frozen client module table). Platform
 * modules (react, react/jsx-runtime, cordis, and the shared client UI
 * packages) stay external; everything else is inlined.
 */
import { build } from 'esbuild'
import { copyFileSync, mkdirSync } from 'node:fs'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { portableBundle, portableSource } from './scripts/artifact-paths.mjs'

const PACKAGE_ID = 'dsh-knowledge'

process.chdir(fileURLToPath(new URL('./', import.meta.url)))

/**
 * esbuild stamps inlined module file markers with the source file's path. For
 * files inside this package the path stays relative, but code pulled in from a
 * sibling DSH checkout (schemastery → cosmokit) carries the build machine's
 * absolute path — both in the bundle comments and the sourcemap `sources`.
 * Scrub those to a neutral `dsh/` form so no machine path ships in the tarball
 * (line counts are unchanged, so the maps stay aligned).
 */
async function scrubMachinePaths(outfile) {
  const js = await readFile(outfile, 'utf8')
  const scrubbedJs = portableBundle(js)
  if (scrubbedJs !== js) await writeFile(outfile, scrubbedJs)
  const path = `${outfile}.map`
  const map = JSON.parse(await readFile(path, 'utf8'))
  map.sources = map.sources.map(portableSource)
  await writeFile(path, JSON.stringify(map))
}

// Host: DSH/cordis/zod packages are peer-provided; document parsers are
// runtime dependencies resolved from node_modules. Everything else bundles.
const hostExternal = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-*',
  'zod',
  'pdf-parse',
  'mupdf',
  'mammoth',
  'jszip',
  'word-extractor',
  '@firecrawl/anydoc',
  '@huggingface/transformers',
  'onnxruntime-node',
  'pdfjs-dist',
  'tesseract.js',
  'tesseract.js-core',
  'ppu-paddle-ocr',
  'ppu-ocv',
  '@napi-rs/canvas',
  '@techstark/opencv-js',
  'onnxruntime-node',
  'undici',
  'turndown',
]

const hostEntries = [
  ['src/index.ts', 'lib/index.js'],
  ['src/bridge.ts', 'lib/bridge.js'],
  ['src/knowledge/index.ts', 'lib/knowledge/index.js'],
  // Managed MinerU deployment controller used by the local release smoke.
  // Kept as a bundled public runtime entry so smoke tests exercise production code.
  ['src/knowledge/mineru-deployment.ts', 'lib/knowledge/mineru-deployment.mjs'],
  ['src/tool-knowledge/index.ts', 'lib/tool-knowledge/index.js'],
  // Local embedding inference process: a separate ESM bundle loaded via
  // child_process IPC, so a native ONNX crash or timeout can be recovered
  // without restarting DSH itself.
  ['src/knowledge/embed-process.ts', 'lib/knowledge/embed-process.mjs'],
  // Local cross-encoder reranking runs in a child process, not the embedding
  // worker, so a hard timeout can terminate it without blocking embeddings or
  // reloading onnxruntime in a replacement worker thread on Linux.
  ['src/knowledge/rerank-process.ts', 'lib/knowledge/rerank-process.mjs'],
  ['src/knowledge/grep-worker.mjs', 'lib/knowledge/grep-worker.mjs'],
  ['src/knowledge/vector-sql.mjs', 'lib/knowledge/vector-sql.mjs'],
  ['src/knowledge/lexical-worker.mjs', 'lib/knowledge/lexical-worker.mjs'],
  ['src/knowledge/sqlite-checkpoint.mjs', 'lib/knowledge/sqlite-checkpoint.mjs'],
  // pdf-parse worker: pdf-parse v1 leaks an unhandled rejection when a document
  // fails to load (its unawaited doc.destroy() never runs), which Node 22
  // escalates to a host-level unhandled rejection on every scanned/corrupt PDF.
  // Plain .mjs on purpose: a worker thread is started by Node's own loader, so
  // the same relative URL has to resolve in src/ (tests) and lib/ (runtime).
  ['src/knowledge/citation-pdf-worker.mjs', 'lib/knowledge/citation-pdf-worker.mjs'],
  ['src/knowledge/pdf-parse-worker.mjs', 'lib/knowledge/pdf-parse-worker.mjs'],
]

// Build alongside lib so source-map relative paths keep their meaning. The
// previous output stays available if bundling or declaration emission fails.
const stage = await mkdtemp('.kb-build-')
const staged = name => join(stage, name.replace(/^lib\//, ''))
try {
  await compile()
  const backup = stage + '-previous'
  let previous = false
  try {
    await rename('lib', backup)
    previous = true
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  try {
    await rename(stage, 'lib')
  } catch (error) {
    if (previous) await rename(backup, 'lib')
    throw error
  }
  if (previous) await rm(backup, { recursive: true, force: true })
} finally {
  await rm(stage, { recursive: true, force: true })
}

async function compile() {
  for (const [entry, output] of hostEntries) {
    const outfile = staged(output)
    await build({
      entryPoints: [entry],
      outfile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: ['node20'],
      sourcemap: true,
      sourcesContent: process.env.NODE_ENV === 'development',
      external: hostExternal,
      loader: { '.md': 'text', '.py': 'text' },
      logLevel: 'info',
    })
    await scrubMachinePaths(outfile)
  }

  // Non-TypeScript runtime assets: the SMB/LDAP worker is spawned as a Python
  // script, so it must exist next to the bundles in a packed install. Source
  // checkouts resolve the `src/runtime/` copy instead.
  mkdirSync(staged('lib/runtime/ad'), { recursive: true })
  copyFileSync('src/runtime/ad/check_access.py', staged('lib/runtime/ad/check_access.py'))
  mkdirSync(staged('lib/runtime/embed'), { recursive: true })
  for (const worker of ['ov_embed.py', 'ov_adapter.py', 'cuda_embed.py', 'cuda_qwen.py']) {
    copyFileSync(`src/runtime/embed/${worker}`, staged(`lib/runtime/embed/${worker}`))
  }
  // OvisOCR3 installer pins. The host bundle reads these next to itself at
  // runtime (`lib/runtime/ocr3/`), so a packed install needs the files copied;
  // source checkouts read the `src/runtime/ocr3/` copies instead.
  mkdirSync(staged('lib/runtime/ocr3'), { recursive: true })
  copyFileSync('src/runtime/ocr3/release.json', staged('lib/runtime/ocr3/release.json'))
  copyFileSync('src/runtime/ocr3/bootstrap.json', staged('lib/runtime/ocr3/bootstrap.json'))

  // Client: the platform modules the shell shares into the frozen module table.
  const clientExternal = [
    'react',
    'react/jsx-runtime',
    'react-dom',
    'react-dom/client',
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-client-ui-slots',
    '@deepseek-ai/dsh-client-web-react',
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-ui-attachment',
    '@deepseek-ai/dsh-client-schema-form',
  ]

  await build({
    entryPoints: ['src/ui/client/index.tsx'],
    outfile: staged('lib/client.js'),
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: ['es2020'],
    sourcemap: true,
    sourcesContent: process.env.NODE_ENV === 'development',
    jsx: 'automatic',
    external: clientExternal,
    define: {
      'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
      'import.meta.env': JSON.stringify({ MODE: process.env.NODE_ENV ?? 'production' }),
    },
    banner: {
      js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PACKAGE_ID)}, factory: (require) => {\nvar module = { exports: {} };\n`,
    },
    footer: {
      js: 'return module.exports; } });',
    },
    logLevel: 'info',
  })

  await scrubMachinePaths(staged('lib/client.js'))

  // Type declarations for the `exports.types` entries. esbuild strips types, so
  // `tsc` emits them separately from the same sources into `lib/types`.
  execFileSync(
    process.execPath,
    [fileURLToPath(import.meta.resolve('typescript/bin/tsc')), '-p', 'tsconfig.build.json', '--declarationDir', staged('lib/types')],
    { stdio: 'inherit' },
  )
}
