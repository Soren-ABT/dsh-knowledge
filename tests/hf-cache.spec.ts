import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isDownloadedAt, localModelFingerprint } from '../src/knowledge/embedding-readiness.js'
import { migrateLocalCacheFiles } from '../src/knowledge/local-cache-migration.js'
import { descriptors, registerModel, unregisterModel } from '../src/knowledge/local-model-registry.js'
import { TOKENIZER_MARKER } from '../src/knowledge/local-tokenizer-cache.js'
import { checkWeightDirectory, removeWeightFiles } from '../src/knowledge/local-weight-cache.js'

vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  return { ...original, rename: vi.fn(original.rename) }
})

let root: string
let source: string
let target: string
const registry = '.dsh-rerank-models.json'
const file = (dir: string, id: string) => join(dir, id, 'onnx', 'model_quantized.onnx')
async function addWeights(dir: string, id: string, data = id) {
  await mkdir(join(dir, id, 'onnx'), { recursive: true })
  await writeFile(file(dir, id), data)
  await writeFile(join(dir, id, 'config.json'), '{}')
  await writeFile(join(dir, id, 'tokenizer.json'), '{}')
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-hf-cache-'))
  source = join(root, 'models')
  target = join(root, 'target')
  await mkdir(source)
})
afterEach(async () => {
  vi.mocked(rename).mockRestore()
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
})

describe('managed weights and local model registry', () => {
  it('retains distinct tokenizer keys and rejects collisions with legacy single-part weights', async () => {
    await writeFile(join(source, registry), JSON.stringify({ schemaVersion: 1, rerankers: [{ id: 'legacy', addedAt: 3 }] }))
    await expect(registerModel(source, 'LEGACY/new', 'embedding')).rejects.toThrow('conflicts')
    await Promise.all([
      registerModel(source, 'legacy', 'tokenizer'),
      registerModel(source, 'lab/new', 'embedding'),
      registerModel(source, 'lab/new', 'tokenizer'),
      registerModel(source, 'lab/another', 'embedding'),
    ])
    await expect(registerModel(source, 'Lab/New', 'reranking')).rejects.toThrow('conflicts')
    await unregisterModel(source, 'lab/new', 'tokenizer')
    const list = await descriptors(source)
    expect(list.filter(model => model.id === 'legacy')).toHaveLength(2)
    expect(list.filter(model => model.id === 'lab/new').map(model => model.kind)).toEqual(['embedding'])
    expect(list.some(model => model.id === 'lab/another')).toBe(true)
  })

  it('requires real weights and a nonempty vocabulary even with tokenizer settings present', async () => {
    const id = 'lab/new'
    const path = join(source, id)
    await addWeights(source, id)
    await writeFile(join(path, 'tokenizer_config.json'), '{}')
    expect(await isDownloadedAt(path)).toBe(true)
    await writeFile(join(path, 'tokenizer.json'), '')
    expect(await isDownloadedAt(path)).toBe(false)
    await writeFile(join(path, 'vocab.txt'), 'hello')
    expect(await isDownloadedAt(path)).toBe(true)
    await rm(file(source, id))
    await mkdir(file(source, id))
    expect(await isDownloadedAt(path)).toBe(false)
  })

  it('does not treat an unrelated config file and notes as disposable weights', async () => {
    const dir = join(source, 'lab', 'data')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'config.json'), '{}')
    await writeFile(join(dir, 'notes.txt'), 'preserve')
    await expect(removeWeightFiles(source, 'lab/data', '.staging')).rejects.toThrow('unrelated')
    expect(await readFile(join(dir, 'notes.txt'), 'utf8')).toBe('preserve')
  })

  it('refuses linked inner directories when removing staged or installed weights', async () => {
    await addWeights(target, 'foreign/model')
    await mkdir(join(source, 'lab/new'), { recursive: true })
    await symlink(join(target, 'foreign/model/onnx'), join(source, 'lab/new/onnx'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(checkWeightDirectory(source, 'lab/new')).rejects.toThrow('link')
    await expect(removeWeightFiles(source, 'lab/new', '.staging')).rejects.toThrow('link')
    expect(await readFile(file(target, 'foreign/model'), 'utf8')).toBe('foreign/model')
  })
})

describe('per-repository cache migration', () => {
  it('publishes a cross-volume copy before removing the original', async () => {
    await addWeights(source, 'lab/cross')
    await utimes(file(source, 'lab/cross'), 1700000000, 1700000000.1238)
    const fingerprint = await localModelFingerprint(join(source, 'lab/cross'))
    expect(fingerprint).toBeDefined()
    vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error('different volumes'), { code: 'EXDEV' }))
    expect(await migrateLocalCacheFiles(source, target)).toBe(1)
    expect(await localModelFingerprint(join(target, 'lab/cross'))).toBe(fingerprint)
    expect(await readFile(file(target, 'lab/cross'), 'utf8')).toBe('lab/cross')
    await expect(readFile(file(source, 'lab/cross'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(join(target, 'lab'))).toEqual(['cross'])
  })

  it('keeps the source and removes partial copies if cross-volume promotion fails', async () => {
    await addWeights(source, 'lab/cross')
    vi.mocked(rename)
      .mockRejectedValueOnce(Object.assign(new Error('different volumes'), { code: 'EXDEV' }))
      .mockRejectedValueOnce(new Error('locked destination'))
    await expect(migrateLocalCacheFiles(source, target)).rejects.toThrow('locked destination')
    expect(await readFile(file(source, 'lab/cross'), 'utf8')).toBe('lab/cross')
    expect(await readdir(join(target, 'lab'))).toEqual([])
  })

  it('merges siblings and tokenizers while retaining duplicate destinations, notes and staging', async () => {
    await addWeights(source, 'lab/onnx')
    await addWeights(source, 'lab/shared', 'source')
    await addWeights(target, 'lab/shared', 'destination')
    await addWeights(target, 'lab/keep')
    await addWeights(join(source, '.staging'), 'lab/pending')
    await writeFile(join(source, 'lab/personal.txt'), 'note')
    for (const [dir, name] of [[source, 'new'], [target, 'old']]) {
      await mkdir(join(dir, '.dsh-tokenizers', name), { recursive: true })
      await writeFile(join(dir, '.dsh-tokenizers', name, TOKENIZER_MARKER), name)
      await registerModel(dir, 'lab/' + name, 'tokenizer')
    }
    await registerModel(source, 'lab/onnx', 'embedding')
    await registerModel(target, 'lab/keep', 'embedding')
    expect(await migrateLocalCacheFiles(source, target)).toBe(2)
    expect(await migrateLocalCacheFiles(source, target)).toBe(0)
    expect(await readFile(file(target, 'lab/onnx'), 'utf8')).toBe('lab/onnx')
    expect(await readFile(file(source, 'lab/shared'), 'utf8')).toBe('source')
    expect(await readFile(file(target, 'lab/shared'), 'utf8')).toBe('destination')
    expect(await readFile(file(target, 'lab/keep'), 'utf8')).toBe('lab/keep')
    expect(await readFile(file(join(source, '.staging'), 'lab/pending'), 'utf8')).toBe('lab/pending')
    expect(await readFile(join(source, 'lab/personal.txt'), 'utf8')).toBe('note')
    for (const name of ['new', 'old']) {
      expect(await readFile(join(target, '.dsh-tokenizers', name, TOKENIZER_MARKER), 'utf8')).toBe(name)
    }
    expect((await descriptors(target)).filter(model => model.support === 'experimental').map(m => m.id).sort())
      .toEqual(['lab/keep', 'lab/new', 'lab/old', 'lab/onnx'])
  })

  it('rejects a cross-task conflict before moving weights or changing the destination registry', async () => {
    await addWeights(source, 'lab/name')
    await registerModel(source, 'lab/name', 'embedding')
    await registerModel(target, 'lab/name', 'reranking')
    const before = await readFile(join(target, registry), 'utf8')
    await expect(migrateLocalCacheFiles(source, target)).rejects.toThrow('conflicts')
    expect(await readFile(file(source, 'lab/name'), 'utf8')).toBe('lab/name')
    expect(await readFile(join(target, registry), 'utf8')).toBe(before)
  })

  it.each(['.dsh-tokenizers', '.staging', '.rerank-staging', 'lab/model/inside'])(
    'rejects overlapping model data at %s without copying the registry', async path => {
      await addWeights(source, 'lab/model')
      await registerModel(source, 'lab/model', 'embedding')
      const nested = join(source, path)
      await expect(migrateLocalCacheFiles(source, nested)).rejects.toThrow()
      expect(await readFile(file(source, 'lab/model'), 'utf8')).toBe('lab/model')
      await expect(readFile(join(nested, registry))).rejects.toMatchObject({ code: 'ENOENT' })
    })
})
