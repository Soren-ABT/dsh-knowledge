import { createHash } from 'node:crypto'
import { LOCAL_MODEL_RUNTIME } from '../src/knowledge/local-model-runtime.js'
import { migrateModelFiles } from '../src/knowledge/model-migration.js'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setLocalModelCacheDir } from '../src/knowledge/embed.js'
import { assertLocalRerankerReady, cancelLocalModelDownload } from '../src/knowledge/localModels.js'

describe('local rerank readiness gate', () => {
  let root = ''

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-rerank-ready-'))
    setLocalModelCacheDir(root)
  })

  afterEach(async () => {
    setLocalModelCacheDir(undefined)
    await rm(root, { recursive: true, force: true })
  })

  it('keeps repeated cancellation of an absent reranker truthful', async () => {
    for (let i = 0; i < 2; i++) {
      await expect(cancelLocalModelDownload('Xenova/bge-reranker-base')).resolves.toMatchObject({ status: 'not_downloaded' })
    }
  })

  it('fails fast without downloading when the official model is absent', async () => {
    await expect(assertLocalRerankerReady('Xenova/bge-reranker-base'))
      .rejects.toMatchObject({ code: 'model_not_downloaded' })
  })

  it('requires custom models to be explicitly registered', async () => {
    await expect(assertLocalRerankerReady('custom/unregistered-reranker'))
      .rejects.toMatchObject({ code: 'unsupported_model' })
  })

  it('rejects a truncated weights file as not downloaded', async () => {
    const modelRoot = join(root, 'Xenova', 'bge-reranker-base')
    await mkdir(join(modelRoot, 'onnx'), { recursive: true })
    await writeFile(join(modelRoot, 'config.json'), '{}')
    await writeFile(join(modelRoot, 'tokenizer.json'), '{}')
    await writeFile(join(modelRoot, 'onnx', 'model.onnx'), Buffer.alloc(1024))
    await expect(assertLocalRerankerReady('Xenova/bge-reranker-base'))
      .rejects.toMatchObject({ code: 'model_not_downloaded' })
  })

  it('retains a validated reranker through migration and rejects a later tokenizer change', async () => {
    const model = 'Xenova/bge-reranker-base', from = join(root, 'from'), to = join(root, 'to')
    const folder = join(from, model)
    await mkdir(join(folder, 'onnx'), { recursive: true })
    const files = ['config.json', 'onnx/model.onnx', 'tokenizer.json']
    for (const name of files) await writeFile(join(folder, name), name.endsWith('onnx') ? Buffer.alloc(1_000_000) : '{}')
    const entries = await Promise.all(files.map(async path => {
      const info = await stat(join(folder, path))
      return { path, size: info.size, mtimeMs: Math.trunc(info.mtimeMs) }
    }))
    const fingerprint = createHash('sha256').update(JSON.stringify(entries)).digest('hex')
    await writeFile(join(folder, '.dsh-rerank-ready.json'), JSON.stringify({
      schemaVersion: 1, modelId: model, kind: 'reranking', runtime: LOCAL_MODEL_RUNTIME, fingerprint,
    }))
    setLocalModelCacheDir(from)
    await assertLocalRerankerReady(model)
    await migrateModelFiles(from, to, async () => { setLocalModelCacheDir(to) }, () => {})
    await assertLocalRerankerReady(model)
    await writeFile(join(to, model, 'tokenizer.json'), '{"changed":true}')
    await expect(assertLocalRerankerReady(model)).rejects.toMatchObject({ code: 'model_unhealthy' })
  })

  it('treats complete legacy files without a readiness marker as unverified', async () => {
    const modelRoot = join(root, 'Xenova', 'bge-reranker-base')
    await mkdir(join(modelRoot, 'onnx'), { recursive: true })
    await writeFile(join(modelRoot, 'config.json'), '{}')
    await writeFile(join(modelRoot, 'tokenizer.json'), '{}')
    await writeFile(join(modelRoot, 'onnx', 'model.onnx'), Buffer.alloc(1_000_000))
    await expect(assertLocalRerankerReady('Xenova/bge-reranker-base'))
      .rejects.toMatchObject({ code: 'model_unhealthy' })
  })
})
