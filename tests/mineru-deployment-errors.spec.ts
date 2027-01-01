import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import JSZip from 'jszip'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MineruDeployment } from '../src/knowledge/mineru-deployment.js'
import { createDeploymentPlan, DeploymentError } from '../src/knowledge/mineru-deployment-plan.js'
import { MINERU_RUNTIME_VERSION } from '../src/knowledge/mineru-manifest.js'
import { verifyRuntimeVersions, type ManagedService } from '../src/knowledge/mineru-runtime.js'
import { normalizeMineruArchive } from '../src/knowledge/parsed-document.js'
import { ProcessorError } from '../src/knowledge/processor-transport.js'

const directories: string[] = []
const managers: MineruDeployment[] = []
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.dispose()
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true })
})

const versions = { mineru: MINERU_RUNTIME_VERSION, docvortex: '0.12.1' }
type Dependencies = NonNullable<ConstructorParameters<typeof MineruDeployment>[1]>
async function fixture(overrides: Dependencies = {}) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'mineru-diagnostic-'))
  directories.push(dir)
  const root = join(dir, 'deployment')
  const pointer = () => join(dir, 'pointer.json')
  const plan = await createDeploymentPlan({ root }, { files: [] })
  const python = { executable: 'fixture', eligible: true, fingerprint: 'fixture', source: 'fixture' }
  plan.python = python
  const stop = vi.fn(async () => {})
  const deps: Dependencies = {
    acceleration: async () => undefined,
    plan: async () => plan, inspectPython: async () => python,
    prepare: async (_root, id, _signal, _python, done) => {
      done?.('environment')
      done?.('dependencies', versions)
      return join(root, 'envs', id)
    },
    download: vi.fn(async () => {}),
    start: async () => ({ url: 'http://127.0.0.1:18879', apiKey: '', child: {} as ManagedService['child'], stop }),
    probe: vi.fn(async () => {}),
    ...overrides,
  }
  const manager = new MineruDeployment(pointer, deps)
  managers.push(manager)
  async function prepare() {
    await manager.preflight({ root })
    await manager.prepare(plan.id)
    for (let i = 0; i < 500; i++) {
      const status = await manager.status()
      if (!status.active) return status
      await delay(5)
    }
    throw new Error('Preparation never settled')
  }
  async function restored() {
    const next = new MineruDeployment(pointer, deps)
    managers.push(next)
    return next.status()
  }
  return { prepare, manager, stop, deps, restored, root, state: join(root, 'deployment.json') }
}

describe('managed MinerU dependency contract', () => {
  it('propagates the confirmed choice, persists a fallback and preserves it across a restart', async () => {
    const launch = vi.fn<NonNullable<Dependencies['start']>>(async (_root, _env, _port, _signal, _saved, run) => {
      expect(run?.device).toBe('auto')
      run?.update({ effectiveDevice: 'cuda' })
      run?.update({ effectiveDevice: 'cpu', fallbackReason: 'cuda_failed' })
      return { url: 'http://127.0.0.1:18879', apiKey: '', child: {} as ManagedService['child'], stop: async () => {} }
    })
    const run = await fixture({ start: launch, acceleration: async () => '1.23.2' })
    const expected = { phase: 'ready', device: 'auto', effectiveDevice: 'cpu', fallbackReason: 'cuda_failed' }
    expect(await run.prepare()).toMatchObject(expected)
    expect(launch).toHaveBeenCalledOnce()
    expect(await run.restored()).toMatchObject(expected)
  })

  it.each([['3.10.20', '0.5.18'], ['3.11.9', '0.12.1'], ['3.13.7', '0.12.1'], ['3.14.7', '0.12.1']])(
    'matches preflight and installed packages on Python %s', async (version, expected) => {
      const { manager, root } = await fixture({ inspectPython: async () => ({ executable: 'fixture', eligible: true, version, source: 'manual' }) })
      const plan = await manager.preflight({ root, pythonExecutable: 'fixture' })
      expect(plan.docvortexVersion).toBe(expected)
      expect(verifyRuntimeVersions(plan.runtimeVersion + '|' + expected, { mineru: plan.runtimeVersion, docvortex: expected })).toEqual({ mineru: '4.0.6', docvortex: expected })
    })
  it.each(['4.0.6|0.5.18', '4.0.7|0.12.1', '4.0.6|0.12.1|extra', '', '4.0.6|unknown'])(
    'rejects drift without trusting arbitrary metadata (%s)', output => {
      expect(() => verifyRuntimeVersions(output, versions)).toThrowError(expect.objectContaining({ code: 'runtime_dependency_mismatch' }))
    })
})

async function probeVersion(version: string) {
  const zip = new JSZip()
  zip.file('middle_json.json', JSON.stringify({ schema: 'docvortex.middle', schema_version: version, is_full_document: true, pages: [] }))
  await normalizeMineruArchive(await zip.generateAsync({ type: 'uint8array' }), Buffer.from('test PDF'), { tier: 'basic' })
}

describe('managed MinerU probe diagnostics (#130)', () => {
  it('preserves a numeric schema version, keeps inference unverified and releases the lock', async () => {
    const run = await fixture({ probe: () => probeVersion('9.9') })
    const status = await run.prepare()
    expect(status).toMatchObject({ phase: 'failed', versions, validation: { dependencies: true, inference: false },
      error: { code: 'unsupported_schema', schemaVersion: '9.9' } })
    expect(status.error?.message).toContain('2.0 or 2.1')
    expect(JSON.parse(await readFile(run.state, 'utf8')).status.error).toEqual(status.error)
    expect(run.stop).toHaveBeenCalledOnce()
    await expect(stat(join(run.root, '.operation.lock'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(run.manager.start()).rejects.toMatchObject({ code: 'not_ready' })
  })

  it('never echoes an untrusted schema version', async () => {
    const run = await fixture({ probe: () => probeVersion('3.0 private-text') })
    const status = await run.prepare()
    expect(status.error?.code).toBe('unsupported_schema')
    expect(status.error?.schemaVersion).toBeUndefined()
    expect(await readFile(run.state, 'utf8')).not.toContain('private-text')
  })

  it.each([
    [new ProcessorError('network_error', 'private-text'), 'network_error'],
    [new ProcessorError('timeout', 'private-text'), 'timeout'],
    [new ProcessorError('processing_failed', 'private-text'), 'processing_failed'],
    [new ProcessorError('untrusted-private-text', 'private-text'), 'preparation_failed'],
    [new ProcessorError('constructor', 'private-text'), 'preparation_failed'],
    [Object.assign(new Error('private-text'), { code: 'unsupported_schema' }), 'preparation_failed'],
  ] as const)('exposes only a recognized processor code (%s)', async (failure, code) => {
    const run = await fixture({ probe: async () => { throw failure } })
    const status = await run.prepare()
    expect(status.error?.code).toBe(code)
    expect(JSON.stringify(status)).not.toContain('private-text')
    expect(await readFile(run.state, 'utf8')).not.toContain('private-text')
  })

  it('checks the saved versions at launch and retains a dependency mismatch on restart', async () => {
    const run = await fixture()
    await run.prepare()
    const start = vi.fn<NonNullable<Dependencies['start']>>(async (_root, _env, _port, _signal, saved) => {
      verifyRuntimeVersions('4.0.6|0.5.18', saved!)
      throw new Error('Unexpected version match')
    })
    const restored = new MineruDeployment(() => join(run.root, '..', 'pointer.json'), { ...run.deps, validate: async () => {}, start })
    managers.push(restored)
    await restored.start()
    for (let i = 0; i < 500 && (await restored.status()).active; i++) await delay(5)
    const status = await restored.status()
    expect(start).toHaveBeenCalledOnce()
    expect(status).toMatchObject({ phase: 'failed', service: 'error', error: { code: 'runtime_dependency_mismatch' } })
    expect((await run.restored()).error?.code).toBe('runtime_dependency_mismatch')
  })

  it('stops before downloading models when dependencies fail verification', async () => {
    const run = await fixture({ prepare: async () => { throw new DeploymentError('runtime_dependency_mismatch', 'Unexpected dependency versions.') } })
    expect(await run.prepare()).toMatchObject({ phase: 'failed', error: { code: 'runtime_dependency_mismatch' }, validation: { dependencies: false } })
    expect(run.deps.download).not.toHaveBeenCalled()
    expect(run.deps.probe).not.toHaveBeenCalled()
    expect(JSON.parse(await readFile(run.state, 'utf8')).status.error.code).toBe('runtime_dependency_mismatch')
    expect((await run.restored()).phase).toBe('absent')
  })

  it('preserves the verified environment and its versions when a replacement fails, even after restart', async () => {
    const run = await fixture()
    expect(await run.prepare()).toMatchObject({ phase: 'ready', versions })
    const probe = vi.mocked(run.deps.probe!)
    probe.mockImplementationOnce(() => probeVersion('2.2'))
    const expected = { phase: 'ready', versions, active: false, service: 'stopped', error: { code: 'unsupported_schema', schemaVersion: '2.2' } }
    expect(await run.prepare()).toMatchObject(expected)
    expect(await run.restored()).toMatchObject(expected)
    const saved = JSON.parse(await readFile(run.state, 'utf8'))
    saved.status.versions.docvortex = 'private-text'
    saved.status.error.schemaVersion = 'private-text'
    saved.status.error.message = 'private-text'
    await writeFile(run.state, JSON.stringify(saved))
    const restored = await run.restored()
    expect(restored.versions).toBeUndefined()
    expect(restored.error?.code).toBe('unsupported_schema')
    expect(JSON.stringify(restored)).not.toContain('private-text')
  })

  it('gives cancellation priority over late probe errors', async () => {
    const run = await fixture({ probe: async () => {
      run.manager.cancel()
      throw new ProcessorError('unsupported_schema', 'late error')
    } })
    expect(await run.prepare()).toMatchObject({ phase: 'canceled', error: { code: 'canceled' } })
    expect(run.stop).toHaveBeenCalledOnce()
  })

  it.each([true, false])('retains the lock when the probe cannot stop (canceled=%s)', async canceled => {
    const run = await fixture({ probe: async () => {
      if (canceled) run.manager.cancel()
      await probeVersion('2.2')
    } })
    run.stop.mockRejectedValueOnce(new Error('private-text'))
    expect(await run.prepare()).toMatchObject({ phase: 'failed', error: { code: 'shutdown_failed' } })
    expect(await stat(join(run.root, '.operation.lock'))).toBeDefined()
    await expect(run.manager.preflight({ root: run.root })).rejects.toMatchObject({ code: 'service_running' })
  })

  it('never advertises a locked service as ready after cancellation and failed shutdown', async () => {
    const run = await fixture({ validate: async () => {
      run.manager.cancel()
      throw new DeploymentError('shutdown_failed', 'Still running.')
    } })
    expect((await run.prepare()).phase).toBe('ready')
    await run.manager.start()
    const status = await run.manager.stop()
    expect(status).toMatchObject({ phase: 'interrupted', service: 'error', error: { code: 'shutdown_failed' } })
    expect(await stat(join(run.root, '.operation.lock'))).toBeDefined()
    await expect(run.manager.start()).rejects.toMatchObject({ code: 'installation_locked' })
  })
})
