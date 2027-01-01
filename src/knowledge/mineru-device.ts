import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdir } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import { checkDeploymentPath, DeploymentError } from './mineru-deployment-plan.js'
import type { MineruDevice, MineruDeviceStatus, MineruFallbackReason, MineruPythonEnvironment } from './mineru-deployment-types.js'

export type DeviceRun = {
  device: MineruDevice
  update: (status: MineruDeviceStatus) => void
}

export function gpuVersion(python: MineruPythonEnvironment, platform = process.platform, arch = process.arch) {
  if (!python.eligible || arch !== 'x64' || !['win32', 'linux'].includes(platform)) return
  if (!/^3\.1[0-4]\./.test(python.version ?? '')) return
  return python.version?.startsWith('3.14.') ? '1.24.4' : '1.23.2'
}

/** A conservative gate for device 0. ORT still has to load and run the model. */
export function gpuBlocker(freeMiB: string): MineruFallbackReason | undefined {
  if (!/^\d+$/.test(freeMiB.trim())) return 'no_gpu'
  if (Number(freeMiB) < 2048) return 'low_memory'
}

export async function gpuFreeMemory(signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  if (process.arch !== 'x64' || !['linux', 'win32'].includes(process.platform)) return ''
  const free = await new Promise<string>(resolve => {
    execFile('nvidia-smi', ['--id=0', '--query-gpu=memory.free', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 3000, maxBuffer: 4096, signal, shell: false },
      (error, output) => resolve(error ? '' : output))
  })
  signal.throwIfAborted()
  return free.trim()
}

export async function planAcceleration(device: MineruDevice, python: MineruPythonEnvironment | undefined,
  signal: AbortSignal, available = gpuFreeMemory, libraries = cudaLibrariesPresent): Promise<string | undefined> {
  if (device !== 'auto' || !python) return
  const version = gpuVersion(python)
  // A local LLM can hold VRAM during setup. Recheck available memory at every
  // launch so freeing it later does not require reinstalling the environment.
  if (version && gpuBlocker(await available(signal)) !== 'no_gpu' && await libraries()) return version
}

export async function gpuEnvironment(root: string): Promise<NodeJS.ProcessEnv> {
  const cache = await checkDeploymentPath(join(root, 'cuda-cache'))
  try {
    await mkdir(cache, { recursive: true })
    await access(cache, constants.W_OK)
  } catch (error) {
    if (!['EEXIST', 'EACCES', 'EROFS', 'EPERM', 'ENOSPC', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    throw new DeploymentError('cuda_cache_unavailable', 'Cannot create the CUDA cache. Check disk space and directory permissions.')
  }
  const env: NodeJS.ProcessEnv = { CUDA_CACHE_PATH: cache, CUDA_CACHE_MAXSIZE: '268435456' }
  if (process.platform === 'linux') {
    const dirs = process.env.LD_LIBRARY_PATH?.split(':').filter(isAbsolute)
    if (dirs?.length) env.LD_LIBRARY_PATH = dirs.join(':')
  }
  return env
}

/** Avoid downloading the optional Windows wheel if its native dependencies are absent. */
async function cudaLibrariesPresent(): Promise<boolean> {
  if (process.platform !== 'win32') return true // Linux may use ldconfig.
  const paths = (process.env.PATH ?? '').split(delimiter).filter(p => isAbsolute(p) && !p.startsWith('\\\\'))
  for (const lib of ['cudnn64_9.dll', 'cudart64_12.dll', 'cublas64_12.dll']) {
    if (!await Promise.all(paths.map(p => access(join(p, lib)).then(() => true, () => false))).then(matches => matches.some(Boolean))) return false
  }
  return true
}

export function parseDeviceMarker(line: string): MineruDeviceStatus | undefined {
  if (line === 'DSH_MINERU_DEVICE=cuda') return { effectiveDevice: 'cuda' }
  if (line === 'DSH_MINERU_DEVICE=cuda_failed') return { effectiveDevice: 'cpu', fallbackReason: 'cuda_failed' }
}

export interface GpuRuntime { target: string; smallBatch: boolean }

export async function chooseRuntime(envRoot: string, run: DeviceRun, signal: AbortSignal, available = gpuFreeMemory): Promise<GpuRuntime | undefined> {
  if (run.device === 'cpu') {
    run.update({ effectiveDevice: 'cpu' })
    return
  }
  const free = await available(signal)
  const reason = gpuBlocker(free)
  if (!reason) {
    const target = await checkDeploymentPath(join(envRoot, 'gpu'))
    const lib = await checkDeploymentPath(join(target, 'onnxruntime', '__init__.py'))
    if (await access(lib).then(() => true, () => false)) return { target, smallBatch: Number(free) < 4096 }
  }
  run.update({ effectiveDevice: 'cpu', fallbackReason: reason ?? 'runtime_unavailable' })
}
