import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, it, expect, vi } from 'vitest'
import { chooseRuntime, gpuFreeMemory, gpuBlocker, gpuEnvironment, gpuVersion, parseDeviceMarker, planAcceleration } from '../src/knowledge/mineru-device.js'

const python = { eligible: true, executable: 'python', version: '3.13.7', source: 'manual' }
const signal = new AbortController().signal
describe('managed MinerU device selection', () => {
  it('selects a wheel only on supported Python and host combinations', () => {
    expect(gpuVersion(python, 'win32', 'x64')).toBe('1.23.2')
    expect(gpuVersion({ ...python, version: '3.10.20' }, 'linux', 'x64')).toBe('1.23.2')
    expect(gpuVersion({ ...python, version: '3.14.7' }, 'win32', 'x64')).toBe('1.24.4')
    expect(gpuVersion({ ...python, version: '3.15.0' }, 'linux', 'x64')).toBeUndefined()
    expect(gpuVersion(python, 'darwin', 'arm64')).toBeUndefined()
    expect(gpuVersion({ ...python, eligible: false })).toBeUndefined()
  })

  it('never probes or downloads for CPU-only requests', async () => {
    const probe = vi.fn(async () => '6000')
    const update = vi.fn()
    expect(await planAcceleration('cpu', python, signal, probe)).toBeUndefined()
    expect(await chooseRuntime('', { device: 'cpu', update }, signal, probe)).toBeUndefined()
    expect(probe).not.toHaveBeenCalled()
    expect(update).toHaveBeenCalledWith({ effectiveDevice: 'cpu' })
  })

  it('skips downloading when native libraries are missing', async () => {
    expect(await planAcceleration('auto', python, signal, async () => '6000', async () => false)).toBeUndefined()
  })

  it('offers a GPU runtime for a busy GPU and rechecks free memory on launch', async () => {
    const busy = async () => '1200'
    expect(await planAcceleration('auto', python, signal, busy, async () => true)).toBe(gpuVersion(python))
    expect(await planAcceleration('auto', python, signal, async () => '', async () => true)).toBeUndefined()
    const update = vi.fn()
    await chooseRuntime('', { device: 'auto', update }, signal, busy)
    expect(update).toHaveBeenCalledWith({ effectiveDevice: 'cpu', fallbackReason: 'low_memory' })
  })

  it('keeps the driver cache in the managed root and classifies a cache conflict as recoverable', async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-cache-'))
    try {
      const path = join(root, 'cuda-cache')
      expect(await gpuEnvironment(root)).toMatchObject({ CUDA_CACHE_PATH: path, CUDA_CACHE_MAXSIZE: '268435456' })
      await rm(path, { recursive: true })
      await writeFile(path, 'reserved')
      await expect(gpuEnvironment(root)).rejects.toMatchObject({ code: 'cuda_cache_unavailable' })
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('uses the CPU for missing or busy GPUs and ignores inconsistent command output', async () => {
    for (const sample of ['', 'N/A', '1234 MiB', '5000\n6000', 'error: 9000']) expect(gpuBlocker(sample)).toBe('no_gpu')
    expect(gpuBlocker('2047')).toBe('low_memory')
    expect(gpuBlocker('2048\r\n')).toBeUndefined()
    for (const fallbackReason of ['no_gpu', 'low_memory'] as const) {
      const update = vi.fn()
      await chooseRuntime('', { device: 'auto', update }, signal, async () => fallbackReason === 'no_gpu' ? '' : '1024')
      expect(update).toHaveBeenCalledWith({ effectiveDevice: 'cpu', fallbackReason })
    }
  })

  it('ignores a partial install, and waits for a real CUDA session before announcing acceleration', async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-device-'))
    const update = vi.fn()
    const probe = async () => '4096'
    try {
      await mkdir(join(root, 'gpu-pending', 'onnxruntime'), { recursive: true })
      await chooseRuntime(root, { device: 'auto', update }, signal, probe)
      expect(update).toHaveBeenCalledWith({ effectiveDevice: 'cpu', fallbackReason: 'runtime_unavailable' })
      update.mockClear()
      await mkdir(join(root, 'gpu', 'onnxruntime'), { recursive: true })
      await writeFile(join(root, 'gpu', 'onnxruntime', '__init__.py'), '')
      expect(await chooseRuntime(root, { device: 'auto', update }, signal, probe)).toEqual({ target: join(root, 'gpu'), smallBatch: false })
      for (const free of ['2048', '4095']) {
        expect(await chooseRuntime(root, { device: 'auto', update }, signal, async () => free)).toEqual({ target: join(root, 'gpu'), smallBatch: true })
      }
      expect(update).not.toHaveBeenCalled()
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('only accepts device markers, never arbitrary text from the service', () => {
    expect(parseDeviceMarker('DSH_MINERU_DEVICE=cuda')).toEqual({ effectiveDevice: 'cuda' })
    expect(parseDeviceMarker('DSH_MINERU_DEVICE=cuda_failed')).toEqual({ effectiveDevice: 'cpu', fallbackReason: 'cuda_failed' })
    expect(parseDeviceMarker('DSH_MINERU_DEVICE=cuda secret')).toBeUndefined()
    expect(parseDeviceMarker('CUDAExecutionProvider')).toBeUndefined()
  })

  it('preserves cancellation instead of treating it as a missing GPU', async () => {
    await expect(gpuFreeMemory(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  })
})
