import { describe, expect, it, vi } from 'vitest'
import { CudaDevice } from '../src/knowledge/cuda-device.js'

const first = 'GPU-11111111-2222-3333-4444-555555555555'
const other = 'GPU-66666666-7777-8888-9999-aaaaaaaaaaaa'
describe('physical CUDA admission', () => {
  it.each(['1,0', 'GPU-66666666,GPU-11111111', '0'])('checks and pins the resolved device under visibility %s', async visible => {
    const env = { CUDA_VISIBLE_DEVICES: visible, CUDA_DEVICE_ORDER: 'FASTEST_FIRST', NVIDIA_VISIBLE_DEVICES: '1,0' }
    const call = vi.fn(async (command: string, args: string[], actualEnv: NodeJS.ProcessEnv) => {
      expect(actualEnv).toBe(env)
      if (command === 'runtime-python') return first
      expect(args[0]).toBe('--id=' + first)
      return first + ', 8220'
    })
    const device = new CudaDevice('runtime-python', env, call)
    expect(await device.freeMiB()).toBe(8220)
    expect(device.workerEnv(env).CUDA_VISIBLE_DEVICES).toBe(first)
    expect(await device.freeMiB()).toBe(8220)
    expect(call.mock.calls.filter(([name]) => name === 'runtime-python')).toHaveLength(1)
    expect(env.CUDA_VISIBLE_DEVICES).toBe(visible)
  })
  it.each([first, other])('cross-checks the numeric vLLM mask against the selected UUID (%s)', async verified => {
    const env = { CUDA_VISIBLE_DEVICES: first }
    const device = new CudaDevice('python', env, async (command, args, active) => {
      if (command === 'nvidia-smi') return args[1] === '--query-gpu=index' ? '2' : first + ', 17000'
      return active.CUDA_VISIBLE_DEVICES === '2' ? verified : first
    })
    await device.freeMiB()
    if (verified === first) {
      expect(await device.ocrWorkerEnv()).toMatchObject({ CUDA_VISIBLE_DEVICES: '2', CUDA_DEVICE_ORDER: 'PCI_BUS_ID' })
    } else await expect(device.ocrWorkerEnv()).rejects.toThrow(/does not match/)
    expect(device.workerEnv(env).CUDA_VISIBLE_DEVICES).toBe(first)
  })
  it('declines an unverified or hidden device', async () => {
    const call = vi.fn(async (command: string) => command === 'nvidia-smi' ? other + ', 8000' : first)
    await expect(new CudaDevice('python', {}, call).freeMiB()).rejects.toThrow(/verify/)
    const hidden = new CudaDevice('python', { CUDA_VISIBLE_DEVICES: '-1' }, call)
    await expect(hidden.freeMiB()).rejects.toThrow(/visible/)
    expect(call).toHaveBeenCalledTimes(2)
  })
})
