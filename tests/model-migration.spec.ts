import { mkdtemp, mkdir, writeFile, readFile, symlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { migrateModelFiles } from '../src/knowledge/model-migration.js'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'kb-models-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const src = join(root, 'src')
  const dst = join(root, 'dst')
  const model = join('vendor', 'demo')
  await mkdir(join(src, model), { recursive: true })
  await writeFile(join(src, model, 'model.onnx'), 'weights')
  await writeFile(join(src, model, 'private.txt'), 'private')
  const commit = vi.fn(async () => {})
  return { src, dst, model, commit, run: () => migrateModelFiles(src, dst, commit, vi.fn()) }
}

describe('managed model migrations', () => {
  it('leaves unrelated siblings and unrelated contents in place', async () => {
    const { src, dst, model, run } = await fixture()
    await mkdir(join(src, 'vendor', 'docs'))
    await writeFile(join(src, 'vendor', 'docs', 'config.json'), '{}')
    expect(await run()).toBe(1)
    expect(await readFile(join(dst, model, 'model.onnx'), 'utf8')).toBe('weights')
    expect(await readFile(join(src, model, 'private.txt'), 'utf8')).toBe('private')
    expect(await readFile(join(src, 'vendor/docs/config.json'), 'utf8')).toBe('{}')
  })

  it('refuses existing destinations, and rolls back when the durable write fails', async () => {
    const { src, dst, model, run, commit } = await fixture()
    await mkdir(join(dst, model), { recursive: true })
    await expect(run()).rejects.toThrow(/exists/)
    expect(commit).not.toHaveBeenCalled()
    await rm(join(dst, model), { recursive: true })
    commit.mockRejectedValueOnce(new Error('disk full'))
    await expect(run()).rejects.toThrow('disk full')
    expect(await readFile(join(src, model, 'model.onnx'), 'utf8')).toBe('weights')
    await expect(readFile(join(dst, model, 'model.onnx'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.skipIf(process.platform === 'win32')('rejects a redirected destination namespace', async () => {
    const { src, dst, run, commit } = await fixture()
    await mkdir(dst)
    await symlink(src, join(dst, 'vendor'))
    await expect(run()).rejects.toThrow(/Unsafe/)
    expect(commit).not.toHaveBeenCalled()
  })
})
