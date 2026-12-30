import { build } from 'esbuild'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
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

  it('retains original models when directory writes cannot be flushed', async () => {
    const { src, dst, model, commit } = await fixture()
    const { open } = await import('node:fs/promises')
    const handle = await open(join(src, model, 'model.onnx'), 'r')
    const proto = Object.getPrototypeOf(handle), sync = proto.sync
    await handle.close()
    const spy = vi.spyOn(proto, 'sync').mockImplementation(async function (this: typeof handle) {
      if ((await this.stat()).isDirectory()) throw Object.assign(new Error('directory sync unavailable'), { code: 'EINVAL' })
      return sync.call(this)
    })
    try {
      const warn = vi.fn()
      expect(await migrateModelFiles(src, dst, commit, warn)).toBe(1)
      expect(commit).toHaveBeenCalledOnce()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('original files were retained'))
      expect(await readFile(join(src, model, 'model.onnx'))).toEqual(await readFile(join(dst, model, 'model.onnx')))
    } finally { spy.mockRestore() }
  })

  it('reuses an unfinished stage after a flush failure and only syncs affected ancestors', async () => {
    const { src, dst, model, run } = await fixture()
    const { open, readdir, stat } = await import('node:fs/promises')
    const handle = await open(join(src, model, 'model.onnx'), 'r')
    const proto = Object.getPrototypeOf(handle), sync = proto.sync
    await handle.close()
    const untouched = await stat(tmpdir())
    let fail = true
    const spy = vi.spyOn(proto, 'sync').mockImplementation(async function (this: typeof handle) {
      const entry = await this.stat()
      if (entry.dev === untouched.dev && entry.ino === untouched.ino) throw new Error('synced an unaffected ancestor')
      // On Windows opening the directory may itself fail. Inject the I/O
      // error on the staged file there so both platforms exercise recovery.
      if (fail && (process.platform === 'win32' ? entry.isFile() : entry.isDirectory())) throw Object.assign(new Error('staging I/O failure'), { code: 'EIO' })
      return sync.call(this)
    })
    try {
      await expect(run()).rejects.toThrow(/I\/O/)
      await expect(run()).rejects.toThrow(/I\/O/)
      const stages = await readdir(join(dst, '.dsh-model-migrations'), { withFileTypes: true })
      expect(stages.filter(entry => entry.isDirectory())).toHaveLength(1)
      fail = false
      expect(await run()).toBe(1)
      expect(await readFile(join(dst, model, 'model.onnx'), 'utf8')).toBe('weights')
    } finally { spy.mockRestore() }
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

  it('migrates sibling models when the new cache is inside their namespace', async () => {
    const { src, model, commit } = await fixture(), target = join(src, 'vendor', 'new-cache')
    expect(await migrateModelFiles(src, target, commit, vi.fn())).toBe(1)
    expect(await readFile(join(target, model, 'model.onnx'), 'utf8')).toBe('weights')
  })

  it('recovers a promoted model after the process dies before the pointer switches', async () => {
    const { src, dst, model, run } = await fixture()
    const script = join(src, '.interrupt.mjs')
    await build({ entryPoints: [fileURLToPath(new URL('../src/knowledge/model-migration.ts', import.meta.url))],
      bundle: true, platform: 'node', format: 'esm', outfile: script })
    const command = "import { pathToFileURL } from 'node:url'; const [p,s,d] = process.argv.slice(1);"
      + "const {migrateModelFiles} = await import(pathToFileURL(p)); await migrateModelFiles(s,d,()=>process.exit(47),()=>{})"
    await expect(promisify(execFile)(process.execPath, ['--input-type=module', '-e', command, script, src, dst])).rejects.toMatchObject({ code: 47 })
    expect(await readFile(join(src, model, 'model.onnx'), 'utf8')).toBe('weights')
    expect(await readFile(join(dst, model, 'model.onnx'), 'utf8')).toBe('weights')
    expect(await run()).toBe(1)
    const original = readFile(join(src, model, 'model.onnx'), 'utf8')
    if (process.platform === 'win32') await expect(original).resolves.toBe('weights')
    else await expect(original).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.skipIf(process.platform === 'win32')('rejects a redirected destination namespace', async () => {
    const { src, dst, run, commit } = await fixture()
    await mkdir(dst)
    await symlink(src, join(dst, 'vendor'))
    await expect(run()).rejects.toThrow(/Unsafe/)
    expect(commit).not.toHaveBeenCalled()
  })
})
