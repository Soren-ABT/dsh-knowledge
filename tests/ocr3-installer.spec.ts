import { isolatedHome } from './helpers/isolated-home.js'
import { loopbackAdmin } from './helpers/loopback-admin.js'
import { runOcr3Command } from '../src/knowledge/ocr3-process.js'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Ocr3Installer } from '../src/knowledge/ocr3-installer.js'
import type { OcrInstallStatus } from '../src/knowledge/ocr3-installer.js'
import { findLegacyOcr3Install, findManagedOcr3Install, legacyOcr3Root, ocr3Paths, ocr3Pin, ocr3Receipt, OcrInstallError, resolveOcr3Root, setConfiguredOcr3Root, validateOcr3Manifest, type Ocr3ModelManifest } from '../src/knowledge/ocr3-release.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import { withNativeOwner } from '../src/knowledge/native-scope.js'
import { CudaDevice } from '../src/knowledge/cuda-device.js'
import { findOvisInstall, resetOvisInstallCache, disposeOvis, ovisOcrPdfPages } from '../src/knowledge/ovis.js'
import { verifyPinnedAsset } from '../src/knowledge/ocr3-download.js'

beforeEach(isolatedHome)

const directories: string[] = []
afterEach(async () => {
  setConfiguredOcr3Root(undefined)
  await Promise.all(directories.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function fixture(): Promise<{ root: string; parent: string }> {
  const parent = await mkdtemp(join(tmpdir(), 'ocr3-installer-'))
  directories.push(parent)
  const root = join(parent, 'install', 'ocr3')
  return { root, parent }
}

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

/** A self-consistent manifest whose identity fields equal the real release pin. */
function manifestFixture(): { manifest: Ocr3ModelManifest; bytes: Buffer } {
  const manifest = {
    schema: 1,
    repo: ocr3Pin.repository,
    tag: ocr3Pin.release.tag,
    source: ocr3Pin.model,
    revision: ocr3Pin.revision,
    license: 'Apache-2.0',
    weight: {
      path: 'model.safetensors',
      bytes: ocr3Pin.weightBytes,
      sha256: ocr3Pin.weightSha256,
      parts: [{ name: 'weights.part-001', offset: 0, bytes: ocr3Pin.weightBytes, sha256: 'a'.repeat(64) }],
    },
    support: {
      name: 'support.tar.gz',
      bytes: 4096,
      sha256: 'b'.repeat(64),
      files: [{ path: 'config.json', bytes: 16, sha256: 'c'.repeat(64) }],
    },
  }
  return { manifest, bytes: Buffer.from(JSON.stringify(manifest)) }
}

it('validates each model asset path even when there is no model cache', () => {
  const { manifest } = manifestFixture()
  manifest.support.files[0].path = 'nested/tokenizer.json'
  expect(() => validateOcr3Manifest(manifest)).not.toThrow()
  for (const path of ['../file', '/file', 'C:file', 'dir\\file', 'dir//file', 'dir/./file', 'dir/../file', 'dir/', '']) {
    manifest.support.files[0].path = path
    expect(() => validateOcr3Manifest(manifest)).toThrow(/pins differ/)
  }
  manifest.support.files[0].path = 'config.json'
  manifest.weight.parts[0].name = '../payload'
  expect(() => validateOcr3Manifest(manifest)).toThrow(/pins differ/)
  manifest.weight.parts[0].name = 'payload'
  manifest.support.name = 'subdir/support.tar.gz'
  expect(() => validateOcr3Manifest(manifest)).toThrow(/pins differ/)
})

it('rejects receipt paths that traverse outside the release even with matching file identities', async () => {
  const { root } = await fixture()
  const paths = ocr3Paths(root)
  const external = join(dirname(root), 'foreign')
  await Promise.all([dirname(paths.python), join(paths.packageDir, 'ovisocr3_pipeline'), paths.modelDir, external]
    .map(path => mkdir(path, { recursive: true })))
  await Promise.all([paths.python, join(paths.packageDir, 'ovisocr3_pipeline', 'cli.py'), join(external, 'python'),
    ...[paths.modelDir, external].flatMap(dir => [join(dir, 'model.safetensors'), join(dir, 'ovisocr3-installed.json')])]
    .map(path => writeFile(path, 'ok')))
  for (const change of [{ python: paths.release + '/../../../foreign/python' }, { modelDir: root + '/../foreign' }]) {
    await writeFile(paths.receipt, JSON.stringify(ocr3Receipt({ ...paths, ...change })))
    expect(findManagedOcr3Install(root)).toBeUndefined()
  }
  await writeFile(paths.receipt, JSON.stringify(ocr3Receipt(paths)))
  expect(findManagedOcr3Install(root)?.python).toEqual(paths.python)
})

it.skipIf(process.platform === 'win32')('allows the managed venv link and rejects links to an external interpreter or model directory', async () => {
  const { root, parent } = await fixture()
  const paths = ocr3Paths(root)
  const interpreter = join(root, 'interpreters', 'cpython', 'bin', 'python3.12')
  const external = join(parent, 'python')
  await Promise.all([dirname(paths.python), dirname(interpreter), join(paths.packageDir, 'ovisocr3_pipeline'), paths.modelDir]
    .map(path => mkdir(path, { recursive: true })))
  await Promise.all([interpreter, external, join(paths.packageDir, 'ovisocr3_pipeline', 'cli.py'),
    join(paths.modelDir, 'model.safetensors'), join(paths.modelDir, 'ovisocr3-installed.json')].map(path => writeFile(path, 'ok')))
  await symlink(external, paths.python)
  await writeFile(paths.receipt, JSON.stringify(ocr3Receipt(paths)))
  expect(findManagedOcr3Install(root)).toBeUndefined()
  await rm(paths.python)
  await symlink(interpreter, paths.python)
  await writeFile(paths.receipt, JSON.stringify(ocr3Receipt(paths)))
  expect(findManagedOcr3Install(root)?.python).toBe(paths.python)
  await rm(paths.modelDir, { recursive: true })
  await symlink(parent, paths.modelDir)
  await writeFile(join(parent, 'model.safetensors'), 'ok')
  await writeFile(join(parent, 'ovisocr3-installed.json'), '{}')
  await writeFile(paths.receipt, JSON.stringify(ocr3Receipt(paths)))
  expect(findManagedOcr3Install(root)).toBeUndefined()
})

interface FakeOptions {
  /** Block the first download until the signal aborts (for cancel/busy tests). */
  blockDownload?: boolean
  /** Real downloader verification (used by the checksum-rejection test). */
  realVerify?: boolean
  /** Skip creating a valid runtime and return an injected error. */
  failRun?: boolean
  /** Pre-populated model cache to link from. */
  cache?: string
}

function fakeDeps(manifest: { bytes: Buffer }, calls: string[][], options: FakeOptions = {}) {
  return {
    download: async (_url: string, path: string, asset: { bytes: number; sha256: string }, report: (bytes: number) => void, signal: AbortSignal): Promise<void> => {
      if (options.blockDownload === true) {
        if (signal.aborted) throw signal.reason
        await new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
      await mkdir(dirname(path), { recursive: true })
      if (asset.sha256 === ocr3Pin.release.manifest.sha256) await writeFile(path, manifest.bytes)
      else await writeFile(path, options.realVerify === true ? Buffer.from('corrupt download') : Buffer.from('pinned fixture bytes'))
      report(asset.bytes)
    },
    verify: options.realVerify === true ? verifyPinnedAsset : async () => true,
    preparePython: async (root: string): Promise<{ python: string; uv: string; env: NodeJS.ProcessEnv }> => {
      const prefix = join(root, 'bootstrap-test')
      await mkdir(prefix, { recursive: true })
      const python = join(prefix, 'python3.12')
      const uv = join(prefix, 'uv')
      await writeFile(python, '#!/bin/sh\nexit 0\n')
      await writeFile(uv, '#!/bin/sh\nexit 0\n')
      return { python, uv, env: { PATH: process.env.PATH ?? '' } }
    },
    run: async (command: string, args: readonly string[], runOptions: { onLine?: (line: string) => void; signal: AbortSignal }): Promise<void> => {
      calls.push([command, ...args])
      if (options.failRun === true) throw new Error('doctor failed')
      if (args.includes('--target')) {
        const target = args[args.indexOf('--target') + 1]!
        await mkdir(join(target, 'ovisocr3_pipeline'), { recursive: true })
        await writeFile(join(target, 'ovisocr3_pipeline', 'model-assets.json'), manifest.bytes)
        await writeFile(join(target, 'ovisocr3_pipeline', 'cli.py'), '# fixture\n')
      } else if (args.includes('venv')) {
        const venv = args[args.length - 1]!
        await mkdir(join(venv, 'bin'), { recursive: true })
        await writeFile(join(venv, 'bin', 'python'), '#!/bin/sh\nexit 0\n')
      } else if (args[0] === '-m' && args[1] === 'ovisocr3_pipeline' && args[2] === 'install') {
        const modelDir = args[args.indexOf('--model-dir') + 1]!
        await mkdir(modelDir, { recursive: true })
        await writeFile(join(modelDir, 'ovisocr3-installed.json'), '{}')
        await writeFile(join(modelDir, 'model.safetensors'), '')
        await truncate(join(modelDir, 'model.safetensors'), ocr3Pin.weightBytes)
        runOptions.onLine?.('Received payload bytes for weights.part-001')
        runOptions.onLine?.('Received payload bytes for support.tar.gz')
      }
    },
    findManaged: (root: string) => findManagedOcr3Install(root),
    findLegacy: () => undefined,
    platformSupported: () => true,
    modelCaches: () => options.cache === undefined ? [] : [options.cache],
  }
}

async function settled(installer: Ocr3Installer): Promise<OcrInstallStatus> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (!installer.running) return installer.status()
    await delay(5)
  }
  throw new Error('installer did not settle')
}

describe('managed OvisOCR3 installer state machine', () => {
  it('reports platform availability before the first install', async () => {
    const { root } = await fixture()
    const installer = new Ocr3Installer({ root: () => root, deps: { platformSupported: () => false } })
    expect(installer.status().supported).toBe(false)
    expect(() => installer.install()).toThrow('Linux x86-64')
  })

  it('terminates a stalled installer and reports a timeout without cancelling the caller', async () => {
    const signal = new AbortController().signal
    await expect(runOcr3Command(process.execPath, ['-e', 'setInterval(() => {}, 5000)'], {
      signal, timeoutMs: 150,
    })).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(signal.aborted).toBe(false)
  })

  it('walks downloading → verifying → installing → ready and commits a discoverable release', async () => {
    const { root } = await fixture()
    const manifest = manifestFixture()
    const calls: string[][] = []
    const states: OcrInstallStatus[] = []
    const installer = new Ocr3Installer({
      root: () => root,
      deps: fakeDeps(manifest, calls),
      onState: status => states.push(status),
    })

    const started = installer.install()
    expect(started.state).toBe('downloading')
    expect(started.progress).toBe(0)
    const finished = await settled(installer)

    expect(finished.state).toBe('ready')
    expect(finished.managed).toBe(true)
    expect(finished.progress).toBe(100)
    expect(finished.receivedBytes).toBe(finished.totalBytes)
    expect(states.map(status => status.state)).toEqual(expect.arrayContaining(['downloading', 'verifying', 'installing', 'ready']))

    const paths = ocr3Paths(root)
    expect(existsSync(paths.receipt)).toBe(true)
    expect(existsSync(join(paths.packageDir, 'ovisocr3_pipeline', 'cli.py'))).toBe(true)
    expect(existsSync(join(paths.modelDir, 'ovisocr3-installed.json'))).toBe(true)
    const discovered = findManagedOcr3Install(root)
    expect(discovered?.python).toBe(paths.python)
    expect(discovered?.modelDir).toBe(paths.modelDir)
    expect(await readdir(root)).not.toEqual(expect.arrayContaining([expect.stringMatching(/^\.staging-/)]))
    expect(calls.find(args => args.includes('--requirement'))).toEqual(
      expect.arrayContaining(['--require-hashes', '--only-binary', ':all:']),
    )
  })

  it('refuses to install into a non-empty directory it does not own', async () => {
    const { root } = await fixture()
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'important.txt'), 'keep me')
    const installer = new Ocr3Installer({ root: () => root, deps: fakeDeps(manifestFixture(), []) })

    installer.install()
    const finished = await settled(installer)

    expect(finished.state).toBe('error')
    expect(finished.message).toMatch(/not owned by this plugin/)
    expect(await readdir(root)).toContain('important.txt')
  })

  it('leaves an unrelated old staging folder in an unmarked destination intact', async () => {
    const { root } = await fixture()
    const staging = join(root, '.staging-backup')
    await mkdir(staging, { recursive: true })
    await writeFile(join(staging, 'keep.txt'), 'original')
    await utimes(staging, new Date(0), new Date(0))
    const installer = new Ocr3Installer({ root: () => root, deps: fakeDeps(manifestFixture(), []) })
    installer.install()
    expect(await settled(installer)).toMatchObject({ state: 'error', message: expect.stringMatching(/not owned/) })
    expect(await readdir(root)).toEqual(['.staging-backup'])
    expect(await readdir(staging)).toEqual(['keep.txt'])
  })

  it('links a hash-verified local model cache instead of downloading it again', async () => {
    const { root, parent } = await fixture()
    const manifest = manifestFixture()
    const cache = join(parent, 'model-cache')
    await mkdir(cache, { recursive: true })
    await writeFile(join(cache, 'model.safetensors'), '')
    await truncate(join(cache, 'model.safetensors'), ocr3Pin.weightBytes)
    await writeFile(join(cache, 'config.json'), 'cached support')
    const installer = new Ocr3Installer({
      root: () => root,
      deps: fakeDeps(manifest, [], { cache }),
    })
    installer.install()
    const finished = await settled(installer)
    expect(finished.state).toBe('ready')
    const modelDir = ocr3Paths(root).modelDir
    expect((await lstat(join(modelDir, 'model.safetensors'))).isSymbolicLink()).toBe(true)
    expect((await lstat(join(modelDir, 'config.json'))).isSymbolicLink()).toBe(true)
  })

  it('rejects a corrupt pinned download, reports error and leaves no registered/staged install', async () => {
    const { root } = await fixture()
    const manifest = manifestFixture()
    const installer = new Ocr3Installer({
      root: () => root,
      deps: fakeDeps(manifest, [], { realVerify: true }),
    })

    installer.install()
    const finished = await settled(installer)
    expect(finished.state).toBe('error')
    expect(finished.message).toMatch(/SHA-256|checksum/i)
    const paths = ocr3Paths(root)
    expect(existsSync(paths.receipt)).toBe(false)
    expect(existsSync(paths.release)).toBe(false)
    expect(existsSync(join(root, 'managed.json'))).toBe(true)
    const entries = await readdir(root)
    expect(entries.some(name => name.startsWith('.staging-'))).toBe(false)
    expect(findManagedOcr3Install(root)).toBeUndefined()
  })

  it('does not acknowledge cancellation after receipt publication begins', async () => {
    const { root } = await fixture()
    let observed: OcrInstallStatus | undefined
    const installer = new Ocr3Installer({
      root: () => root, deps: fakeDeps(manifestFixture(), []),
      onState: status => {
        if (status.state === 'finalizing') observed = installer.cancel()
      },
    })
    installer.install()
    expect(await settled(installer)).toMatchObject({ state: 'ready' })
    expect(observed).toMatchObject({ state: 'finalizing', message: expect.stringContaining('Publishing') })
  })

  it('cancels a running install, clears staging and returns to idle', async () => {
    const { root } = await fixture()
    const manifest = manifestFixture()
    const installer = new Ocr3Installer({
      root: () => root,
      deps: fakeDeps(manifest, [], { blockDownload: true }),
    })
    installer.install()
    expect(installer.running).toBe(true)
    const cancelled = installer.cancel()
    expect(cancelled.state).toBe('downloading')
    const finished = await settled(installer)
    expect(finished.state).toBe('idle')
    expect(finished.message).toMatch(/cancell/i)
    const entries = await readdir(root)
    expect(entries.some(name => name.startsWith('.staging-'))).toBe(false)
    expect(existsSync(ocr3Paths(root).receipt)).toBe(false)
  })

  it('rejects a second install while one runs and after the pipeline is ready', async () => {
    const { root } = await fixture()
    const manifest = manifestFixture()
    const installer = new Ocr3Installer({
      root: () => root,
      deps: fakeDeps(manifest, [], { blockDownload: true }),
    })
    installer.install()
    expect(() => installer.install()).toThrowError(/already running/i)
    installer.cancel()
    await settled(installer)

    const ready = new Ocr3Installer({ root: () => root, deps: fakeDeps(manifest, []) })
    ready.install()
    await settled(ready)
    expect(() => ready.install()).toThrowError(/already installed/i)
  })

  it('checks the current receipt and never interrupts OCR on a rejected request', async () => {
    const { root, parent } = await fixture()
    let path = root, changes = 0
    const installer = new Ocr3Installer({ root: () => path, deps: fakeDeps(manifestFixture(), []),
      beginChange: async () => { changes++; return () => {} } })
    installer.install()
    expect((await settled(installer)).state).toBe('ready')
    expect(() => installer.install()).toThrow(/already installed/i)
    path = join(parent, 'other')
    expect(installer.status()).toMatchObject({ state: 'idle', managed: false })
    await expect(installer.remove()).rejects.toMatchObject({ code: 'not_managed' })
    expect(changes).toBe(1)
    installer.install()
    expect((await settled(installer)).state).toBe('ready')
    await rm(ocr3Paths(path).receipt)
    expect(installer.status().state).toBe('idle')
    expect(changes).toBe(2)
  })

  it('distinguishes a partial installation from legacy availability and unowned directories', async () => {
    const { root } = await fixture()
    const deps = fakeDeps(manifestFixture(), [])
    const installer = new Ocr3Installer({ root: () => root, deps })
    installer.install()
    expect((await settled(installer)).state).toBe('ready')
    await rm(ocr3Paths(root).receipt)
    const mixed = new Ocr3Installer({ root: () => root, deps: { ...deps, findLegacy: () => ({ source: 'legacy', python: 'python', packageDir: 'package', modelDir: 'model' }) } })
    expect(mixed.status()).toMatchObject({ state: 'ready', legacyDetected: true, managed: false, removable: true })
    await writeFile(ocr3Paths(root).marker, JSON.stringify({ schema: 1, root, owner: 'other' }))
    expect(mixed.status().removable).toBe(false)
    expect(mixed.status().revision).toBeUndefined()
  })

  it('shares an exclusive root lock across independent installers and removal', async () => {
    const { root } = await fixture()
    let entered!: () => void
    const changing = new Promise<void>(resolve => { entered = resolve })
    const owner = new Ocr3Installer({ root: () => root, deps: fakeDeps(manifestFixture(), [], { blockDownload: true }),
      beginChange: async () => { entered(); return () => {} } })
    const contender = new Ocr3Installer({ root: () => root, deps: fakeDeps(manifestFixture(), []) })
    owner.install()
    try {
      await changing
      await expect(contender.remove()).rejects.toMatchObject({ code: 'install_locked' })
      contender.install()
      expect((await settled(contender)).state).toBe('error')
      expect(owner.running).toBe(true)
    } finally { owner.cancel(); await settled(owner) }
    const partial = contender.status()
    expect(partial).toMatchObject({ managed: false, removable: true, root })
    expect(partial.revision).toMatch(/^[0-9a-f]{64}$/)
    await contender.remove({ root, revision: partial.revision! })
    expect(existsSync(root)).toBe(false)
  })

  it.each(['', JSON.stringify({ pid: process.pid, createdAt: 1 })])('respects a legacy lock without expiring a live owner (%s)', async contents => {
    const { root } = await fixture()
    await mkdir(root, { recursive: true })
    await writeFile(join(root, '.install.lock'), contents)
    const installer = new Ocr3Installer({ root: () => root, deps: fakeDeps(manifestFixture(), []) })
    installer.install()
    expect((await settled(installer)).state).toBe('error')
    expect(existsSync(join(root, '.install.lock'))).toBe(true)
  })

  it('protects a managed scan across mounts and invalidates discovery after removal', async () => {
    const { root, parent } = await fixture()
    vi.stubEnv('DSH_HOME', join(parent, 'home'))
    const first = new Map(), second = new Map()
    withNativeOwner(first, () => setConfiguredOcr3Root(root))
    withNativeOwner(second, () => setConfiguredOcr3Root(root))
    const installer = new Ocr3Installer({ root: () => root, deps: fakeDeps(manifestFixture(), []) })
    installer.install()
    expect((await settled(installer)).state).toBe('ready')
    expect(withNativeOwner(first, findOvisInstall)?.source).toBe('managed')
    expect(withNativeOwner(second, findOvisInstall)?.source).toBe('managed')
    const controller = new AbortController()
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    const admission = vi.spyOn(CudaDevice.prototype, 'ocrWorkerEnv').mockImplementation(async () => { await hold; return {} })
    const scan = withNativeOwner(first, () => ovisOcrPdfPages(Buffer.from('scan'), controller.signal))
    try {
      await vi.waitFor(() => expect(admission).toHaveBeenCalledOnce())
      await expect(withNativeOwner(second, () => installer.remove())).rejects.toMatchObject({ code: 'install_locked' })
      expect(existsSync(ocr3Paths(root).receipt)).toBe(true)
    } finally {
      controller.abort()
      release()
      admission.mockRestore()
      await expect(scan).rejects.toBeDefined()
      await withNativeOwner(first, disposeOvis)
    }
    await withNativeOwner(second, () => installer.remove())
    expect(withNativeOwner(first, findOvisInstall)).toBeUndefined()
    expect(withNativeOwner(second, findOvisInstall)).toBeUndefined()
  })

  it('allows a separate managed installation beside a partially restored legacy model', async () => {
    const { root, parent } = await fixture()
    vi.stubEnv('DSH_HOME', join(parent, 'home'))
    const legacy = legacyOcr3Root()
    const model = join(legacy, 'models', 'partial')
    const release = join(legacy, 'releases', 'r1')
    await mkdir(model, { recursive: true })
    await mkdir(join(release, 'venv', 'bin'), { recursive: true })
    await mkdir(join(release, 'package', 'ovisocr3_pipeline'), { recursive: true })
    await writeFile(join(release, 'venv', 'bin', 'python'), 'fixture', { mode: 0o755 })
    await writeFile(join(release, 'package', 'ovisocr3_pipeline', 'cli.py'), '# fixture')
    await writeFile(join(model, 'ovisocr3-installed.json'), '{}')
    await writeFile(join(model, 'model.safetensors'), '')
    const installer = new Ocr3Installer({ root: () => root, deps: {
      ...fakeDeps(manifestFixture(), []), findLegacy: () => findLegacyOcr3Install(),
    } })
    expect(installer.status()).toMatchObject({ state: 'idle', legacyDetected: false })
    installer.install()
    expect(await settled(installer)).toMatchObject({ state: 'ready', managed: true })
    expect((await lstat(join(model, 'model.safetensors'))).size).toBe(0)
  })

  it('removes only a managed install and never the legacy install', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'ocr3-remove-'))
    directories.push(parent)
    const home = join(parent, 'home')
    vi.stubEnv('DSH_HOME', home)
    setConfiguredOcr3Root(undefined)
    const root = resolveOcr3Root('')
    const manifest = manifestFixture()
    const installer = new Ocr3Installer({ root: () => root, deps: fakeDeps(manifest, []) })
    installer.install()
    await settled(installer)
    expect(existsSync(root)).toBe(true)

    const legacy = legacyOcr3Root()
    await mkdir(join(legacy, 'releases', 'r1', 'package', 'ovisocr3_pipeline'), { recursive: true })
    await mkdir(join(legacy, 'releases', 'r1', 'venv', 'bin'), { recursive: true })
    await mkdir(join(legacy, 'models', 'm1'), { recursive: true })
    await writeFile(join(legacy, 'releases', 'r1', 'venv', 'bin', 'python'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    await writeFile(join(legacy, 'models', 'm1', 'ovisocr3-installed.json'), '{}')
    expect(findLegacyOcr3Install()).toBeUndefined()
    await writeFile(join(legacy, 'models', 'm1', 'model.safetensors'), 'fixture')
    expect(findLegacyOcr3Install()).toBeUndefined()
    await writeFile(join(legacy, 'releases', 'r1', 'package', 'ovisocr3_pipeline', 'cli.py'), '# fixture')
    expect(findLegacyOcr3Install()).toBeDefined()
    // Discovery prefers the ready managed release over the legacy install.
    resetOvisInstallCache()
    expect(findOvisInstall()?.source).toBe('managed')

    expect(installer.status()).toMatchObject({ managed: true, removable: true })
    const reviewed = { root, revision: installer.status().revision! }
    expect(reviewed.revision).toMatch(/^[a-f0-9]{64}$/)
    await expect(installer.remove({ ...reviewed, root: join(parent, 'other') })).rejects.toMatchObject({ code: 'install_changed' })
    const receipt = ocr3Paths(root).receipt
    await writeFile(receipt, (await readFile(receipt, 'utf8')) + ' ')
    await expect(installer.remove(reviewed)).rejects.toMatchObject({ code: 'install_changed' })
    expect(existsSync(root)).toBe(true)
    await installer.remove({ root, revision: installer.status().revision! })
    expect(existsSync(root)).toBe(false)
    resetOvisInstallCache()
    expect(findOvisInstall()?.source).toBe('legacy')
    expect(existsSync(join(legacy, 'models', 'm1', 'ovisocr3-installed.json'))).toBe(true)

    // A fresh installer now sees only the legacy install and refuses both
    // install and remove in its own root.
    const legacyOnly = new Ocr3Installer({
      root: () => root,
      deps: { ...fakeDeps(manifest, []), findLegacy: () => findLegacyOcr3Install() },
    })
    expect(legacyOnly.status()).toMatchObject({ state: 'ready', managed: false, legacyDetected: true, removable: false })
    expect(() => legacyOnly.install()).toThrowError(/legacy/i)
    await expect(legacyOnly.remove()).rejects.toMatchObject({ code: 'not_managed' })
  })
})

describe('pinned asset verification', () => {
  it('accepts the exact bytes and rejects a changed file or size', async () => {
    const { parent } = await fixture()
    const path = join(parent, 'asset.bin')
    const bytes = Buffer.from('verified fixture bytes')
    const asset = { bytes: bytes.length, sha256: sha(bytes) }
    await writeFile(path, bytes)
    await expect(verifyPinnedAsset(path, asset)).resolves.toBe(true)
    await writeFile(path, 'tampered fixture bytes')
    await expect(verifyPinnedAsset(path, asset)).resolves.toBe(false)
    await writeFile(path, bytes.subarray(0, 5))
    await expect(verifyPinnedAsset(path, asset)).resolves.toBe(false)
    await expect(verifyPinnedAsset(join(parent, 'missing.bin'), asset)).resolves.toBe(false)
  })

  it('refuses unsafe managed roots (filesystem root, home, legacy install)', () => {
    expect(() => resolveOcr3Root('/')).toThrowError(/filesystem root|too close/i)
    expect(() => resolveOcr3Root(legacyOcr3Root())).toThrowError(/legacy|overlap/i)
    expect(() => resolveOcr3Root('relative/path')).toThrowError(/absolute/i)
  })

  it('resolves symlinked ancestors before deciding a root is safe', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'ocr3-symlink-'))
    directories.push(parent)
    const home = join(parent, 'home')
    vi.stubEnv('DSH_HOME', home)
    const legacy = join(home, 'storages', 'knowledge-markdown-v1', 'ocr', 'ocr3')
    await mkdir(legacy, { recursive: true })
    const link = join(parent, 'managed-link')
    await symlink(legacy, link)
    expect(() => resolveOcr3Root(join(link, 'nested'))).toThrowError(/legacy|overlap/i)
    // A configured root inside storages (other than the dedicated default)
    // could hold the library; remove() must never be allowed to delete it.
    expect(() => resolveOcr3Root(join(home, 'storages', 'knowledge-v2', 'raw'))).toThrowError(/outside DSH home/i)
    expect(() => resolveOcr3Root(join(home, 'storages', 'knowledge-ocr3', 'ocr3'))).not.toThrow()
    await expect(new Ocr3Installer({ root: () => resolveOcr3Root(join(link, 'nested')) }).remove())
      .rejects.toMatchObject({ code: 'invalid_root' })
  })
})


describe('managed OCR HTTP surface', () => {
  const status: OcrInstallStatus = {
    state: 'idle', progress: 0, receivedBytes: 0, totalBytes: 0, message: '',
    root: '/tmp/ocr3', managed: false, legacyDetected: false,
  }

  async function serve(service: Record<string, unknown>): Promise<string> {
    const route = knowledgeRoute(service as never)
    if (route.kind !== 'prefix') throw new Error('expected prefix route')
    const server = createServer((req, res) => { void route.handler(req, res) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('missing server address')
    const close = async (): Promise<void> => {
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
    }
    servers.push(close)
    return `http://127.0.0.1:${address.port}/knowledge`
  }

  it('exposes status, install, cancel and remove with the documented 409', async () => {
    const started: string[] = []
    const service = {
      ...loopbackAdmin,
      whenReady: async () => undefined,
      getOcrInstallStatus: () => status,
      startOcrInstall: () => { started.push('install'); throw new OcrInstallError('install_running', 'An OvisOCR3 installation is already running.', 409) },
      cancelOcrInstall: () => { started.push('cancel'); return status },
      removeOcrInstall: async () => { started.push('remove'); return { removed: true, root: status.root } },
    }
    const root = await serve(service)
    const get = await fetch(`${root}/ocr/install-status`)
    expect(get.status).toBe(200)
    expect((await get.json() as { value: OcrInstallStatus }).value.state).toBe('idle')
    const install = await fetch(`${root}/ocr/install`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' }, body: '{}' })
    expect(install.status).toBe(409)
    expect((await install.json() as { error: { code: string } }).error.code).toBe('install_running')
    const cancel = await fetch(`${root}/ocr/install/cancel`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' }, body: '{}' })
    expect(cancel.status).toBe(200)
    const headers = { 'x-dsh-knowledge-management': '1', 'content-type': 'application/json' }
    expect((await fetch(`${root}/ocr/remove`, { method: 'DELETE', headers, body: '{}' })).status).toBe(400)
    const remove = await fetch(`${root}/ocr/remove`, { method: 'DELETE', headers, body: JSON.stringify({ root: status.root, revision: 'a'.repeat(64) }) })
    expect(remove.status).toBe(200)
    expect(started).toEqual(['install', 'cancel', 'remove'])
  })

  it('validates removal arguments and returns 404 for unknown installer routes', async () => {
    const service = {
      ...loopbackAdmin,
      whenReady: async () => undefined,
      getOcrInstallStatus: () => status,
      removeOcrInstall: async () => ({ removed: true, root: status.root }),
    }
    const root = await serve(service)
    const headers = { 'content-type': 'application/json' }
    expect((await fetch(`${root}/ocr/remove`, { method: 'DELETE', headers, body: JSON.stringify({ root: '', revision: 'a'.repeat(64) }) })).status).toBe(400)
    expect((await fetch(`${root}/ocr/remove`, { method: 'DELETE', headers, body: JSON.stringify({ root: status.root, revision: 'not-a-sha256' }) })).status).toBe(400)
    expect((await fetch(`${root}/ocr/unknown`)).status).toBe(404)
  })
})

const servers: Array<() => Promise<void>> = []
afterEach(async () => {
  while (servers.length > 0) await servers.pop()!()
})
