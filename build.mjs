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
import { mkdirSync } from 'node:fs'
import { copyFile, readFile, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, brotliDecompressSync, constants as zlib } from 'node:zlib'

const PACKAGE_ID = 'dsh-knowledge'

// These four JSON assets contain only ranking trees. Preserve the original
// bytes (including full precision split thresholds) and keep decompression
// inside the graph modules' lazy initializers. No filesystem reads at runtime.
const graphWeights = {
  name: 'graph-weights',
  setup(build) {
    build.onLoad({ filter: /[\\/]knowledge[\\/](?:source|agreement|graph|graph-small)-model\.json$/ }, async ({ path }) => {
      const raw = await readFile(path)
      const trees = JSON.parse(raw.toString('utf8'))
      if (!Array.isArray(trees) || !trees.length || !trees.every(tree =>
        Array.isArray(tree) && tree.length && tree.length % 3 === 0 && tree.every(Number.isFinite)
      )) throw new Error('Invalid graph model')
      const compressed = brotliCompressSync(raw, { params: { [zlib.BROTLI_PARAM_QUALITY]: 5 } })
      if (!brotliDecompressSync(compressed).equals(raw)) throw new Error('Graph model round trip failed')
      return {
        loader: 'js',
        contents: `import { brotliDecompressSync } from 'node:zlib'
          export default JSON.parse(brotliDecompressSync(Buffer.from('${compressed.toString('base64')}', 'base64')).toString('utf8'))`,
      }
    })
  },
}
// Keep production stack mappings without duplicating the entire source tree
// in each entry. A development build retains embedded sources for debugging.
const development = process.env.NODE_ENV === 'development'

mkdirSync('lib', { recursive: true })
mkdirSync('lib/knowledge', { recursive: true })
await copyFile('src/knowledge/mineru-device.py', 'lib/knowledge/mineru-device.py')

// Incremental local builds must not pack retired thread entry points.
for (const file of ['lib/knowledge/ocr-worker.mjs', 'lib/knowledge/ocr-worker.mjs.map',
  'lib/types/knowledge/ocr-worker.d.ts', 'lib/types/knowledge/ocr-worker.d.ts.map']) {
  await rm(new URL(file, import.meta.url), { force: true })
}

// A sibling SDK, including one reached via a junction, can leave absolute
// paths or checkout-specific ../ segments in esbuild's markers and maps.
// Normalize only the bundled SDK modules. Keep application sources relative.
function sdkSource(source) {
  const path = source.replaceAll('\\', '/')
  const match = path.match(/\/(vendor\/(?:cosmokit|schemastery)\/[^\r\n]+)$/)
  return match ? 'dsh/' + match[1] : source
}

async function scrubMachinePaths(outfile) {
  const js = await readFile(outfile, 'utf8')
  const scrubbed = js.replace(/^([ \t]*\/\/[ \t]+)([^\r\n]+)/gm, (_, prefix, source) =>
    prefix + sdkSource(source))
  if (scrubbed !== js) await writeFile(outfile, scrubbed)
  const path = `${outfile}.map`
  const map = JSON.parse(await readFile(path, 'utf8'))
  const sources = map.sources.map(sdkSource)
  if (sources.some((source, i) => source !== map.sources[i])) {
    await writeFile(path, JSON.stringify({ ...map, sources }))
  }
}

// Host: DSH/cordis/zod packages are peer-provided; document parsers are
// runtime dependencies resolved from node_modules. Everything else bundles.
const hostExternal = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-*',
  'zod',
  'pdf-parse',
  'mammoth',
  'jszip',
  'saxes',
  'word-extractor',
  '@firecrawl/anydoc',
  '@huggingface/tokenizers',
  '@huggingface/transformers',
  'onnxruntime-node',
  'pdfjs-dist',
  'tesseract.js',
  'tesseract.js-core',
  'ppu-paddle-ocr',
  'ppu-ocv',
  '@napi-rs/canvas',
  '@techstark/opencv-js',
  'undici',
  'mupdf',
  'turndown',
]

const hostEntries = [
  ['src/index.ts', 'lib/index.js'],
  ['src/knowledge/index.ts', 'lib/knowledge/index.js'],
  ['src/knowledge/lexical-worker.ts', 'lib/knowledge/lexical-worker.mjs'],
  // Managed MinerU deployment controller used by the local release smoke.
  // Kept as a bundled public runtime entry so smoke tests exercise production code.
  ['src/knowledge/mineru-deployment.ts', 'lib/knowledge/mineru-deployment.mjs'],
  ['src/tool-knowledge/index.ts', 'lib/tool-knowledge/index.js'],
  // Local embedding inference process: a separate ESM bundle loaded via
  // child_process IPC, so a native ONNX crash or timeout can be recovered
  // without restarting DSH itself.
  ['src/knowledge/embed-process.ts', 'lib/knowledge/embed-process.mjs'],
  // Keep user-supplied tokenizer JSON and CPU-heavy encoding off the host.
  ['src/knowledge/local-tokenizer-worker.mjs', 'lib/knowledge/local-tokenizer-worker.mjs'],
  // Local cross-encoder reranking runs in a child process, not the embedding
  // worker, so a hard timeout can terminate it without blocking embeddings or
  // reloading onnxruntime in a replacement worker thread on Linux.
  ['src/knowledge/rerank-process.ts', 'lib/knowledge/rerank-process.mjs'],
  ['src/knowledge/graph-process.ts', 'lib/knowledge/graph-process.mjs'],
  // OCR inference process: native ONNX/V8 fatals require process isolation.
  ['src/knowledge/ocr-process.ts', 'lib/knowledge/ocr-process.mjs'],
  // pdf-parse worker: pdf-parse v1 leaks an unhandled rejection when a document
  // fails to load (its unawaited doc.destroy() never runs), which Node 22
  // escalates to a host-level unhandled rejection on every scanned/corrupt PDF.
  // Plain .mjs on purpose: a worker thread is started by Node's own loader, so
  // the same relative URL has to resolve in src/ (tests) and lib/ (runtime).
  ['src/knowledge/pdf-parse-worker.mjs', 'lib/knowledge/pdf-parse-worker.mjs'],
  ['src/knowledge/source-page-worker.mjs', 'lib/knowledge/source-page-worker.mjs'],
  ['src/knowledge/sqlite-checkpoint.mjs', 'lib/knowledge/sqlite-checkpoint.mjs'],
]

for (const [entry, outfile] of hostEntries) {
  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    plugins: development ? [] : [graphWeights],
    target: ['node20'],
    minifySyntax: !development,
    sourcesContent: development,
    sourcemap: true,
    external: hostExternal,
    logLevel: 'info',
  })
  await scrubMachinePaths(outfile)
}

// Client: the platform modules the shell shares into the frozen module table.
const clientExternal = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-react',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-attachment',
  '@deepseek-ai/dsh-client-schema-form',
]

// DSH v0.4 registers package-local chunks with the same module loader as
// the entry. Build the entry last so a change to the chunk refreshes the
// owner revision. No additional script is requested during ordinary chat.
for (const [entry, outfile, lazy] of [
  ['src/ui/client/LocalModelsSection.tsx', 'lib/client.models.js', true],
  ['src/ui/client/index.tsx', 'lib/client.js', false],
]) {
  const chunk = lazy ? 'chunk: "client.models.js", ' : ''
  const loader = lazy ? '' : 'const loadKnowledgeModels = () => require.async("./client.models.js");\n'
  await build({
    entryPoints: [entry],
    outfile,
    charset: 'utf8',
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    minify: !development,
    sourcesContent: development,
    target: ['es2020'],
    sourcemap: true,
    jsx: 'automatic',
    external: clientExternal,
    define: {
      'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
      'import.meta.env': JSON.stringify({ MODE: process.env.NODE_ENV ?? 'production' }),
    },
    banner: {
      js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PACKAGE_ID)}, ${chunk}factory: (require) => {\nvar module = { exports: {} };\n${loader}`,
    },
    footer: {
      js: 'return module.exports; } });',
    },
    logLevel: 'info',
  })

  await scrubMachinePaths(outfile)
}

// Type declarations for the `exports.types` entries. esbuild strips types, so
// `tsc` emits them separately from the same sources into `lib/types`.
execFileSync(
  process.execPath,
  [fileURLToPath(import.meta.resolve('typescript/bin/tsc')), '-p', 'tsconfig.build.json'],
  { stdio: 'inherit' },
)
