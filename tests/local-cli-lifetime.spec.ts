import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

// A test runner or web server supplies unrelated active handles. Use a plain
// Node process with only the model RPC in flight to catch early exit code 13.
it('keeps a standalone host alive for inference and shutdown, then lets it exit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-cli-worker-'))
  try {
    const entry = join(root, 'host.mjs')
    await build({
      stdin: {
        resolveDir: fileURLToPath(new URL('../src/knowledge/', import.meta.url)),
        contents: `
          import { embedTexts, rerankLocal, disposeLocalModelWorker } from './embed.ts'
          import { disposeLocalRerankProcess } from './local-rerank.ts'
          import assert from 'node:assert/strict'
          assert.deepEqual(await embedTexts('local', '', 'test/model', '', ['hello']), [[1, 0]])
          await disposeLocalModelWorker()
          assert.deepEqual(await rerankLocal('test/model', 'query', ['a', 'b']), [0.2, 0.9])
          await disposeLocalRerankProcess()
          console.log('finished')
        `,
      },
      platform: 'node', format: 'esm', target: 'node22', bundle: true, outfile: entry,
      plugins: [{ name: 'no-network', setup(builder) {
        builder.onResolve({ filter: /^\.\/net\.js$/ }, () => ({ path: 'net', namespace: 'fixture' }))
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          contents: 'export function applyGlobalProxy() {} export function httpFetch() { throw Error("unexpected network") } export function httpFetchPinnedNoRedirect() { throw Error("unexpected network") } export async function errorBodyText() { return "" }',
        }))
      } }],
    })
    for (const file of ['embed-process.mjs', 'rerank-process.mjs']) {
      await writeFile(join(root, file), `
        process.on('message', ({ id, protocolVersion, operation }) => {
          setTimeout(() => process.send({
            id, protocolVersion, operation, ok: true, vectors: [[1, 0]], scores: [0.2, 0.9],
          }), 50)
        })
      `)
    }
    const result = await promisify(execFile)(process.execPath, [entry], {
      env: { ...process.env, DSH_HOME: root }, timeout: 12_000, windowsHide: true,
    })
    expect(result.stdout.trim()).toBe('finished')
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
}, 20_000)
