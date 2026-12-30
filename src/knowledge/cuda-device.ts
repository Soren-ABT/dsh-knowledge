import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { systemTool } from './system-tool.js'

const exec = promisify(execFile)
// Resolve the logical ordinal with the CUDA driver just as PyTorch does.
// Querying the UUID needs no CUDA context or allocation on the device.
const identity = `import ctypes as c, sys, uuid
lib = c.WinDLL("nvcuda.dll") if sys.platform == "win32" else c.CDLL("libcuda.so.1")
def check(code):
    if code: raise RuntimeError("CUDA driver status " + str(code))
check(lib.cuInit(0))
device, result = c.c_int(), (c.c_ubyte * 16)()
check(lib.cuDeviceGet(c.byref(device), 0))
get = getattr(lib, "cuDeviceGetUuid_v2", None) or lib.cuDeviceGetUuid
check(get(c.byref(result), device))
print("GPU-" + str(uuid.UUID(bytes=bytes(result))))`
const uuidPattern = /^GPU-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
type Execute = (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>
const execute: Execute = async (command, args, env) => (await exec(command === 'nvidia-smi' ? systemTool(command, env) : command, args,
  { env, timeout: 2000, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 8192 })).stdout

export class CudaDevice {
  private uuid?: string
  constructor(private readonly python: string, private readonly env: NodeJS.ProcessEnv,
    private readonly call: Execute = execute) {}

  /** Pin the worker to the verified physical device even after a reorder. */
  workerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return this.uuid ? { ...env, CUDA_VISIBLE_DEVICES: this.uuid } : env
  }

  /** The pinned vLLM release parses CUDA_VISIBLE_DEVICES as numeric NVML
   * indices. Verify the proposed PCI-ordered CUDA mask against the driver's
   * original UUID before handing that mask to the OCR process. */
  async ocrWorkerEnv(): Promise<NodeJS.ProcessEnv> {
    if (!this.uuid && !this.env.CUDA_VISIBLE_DEVICES?.trim().startsWith('GPU-')) return this.env
    const readId = async (env: NodeJS.ProcessEnv) =>
      (await this.call(this.python, ['-I', '-S', '-c', identity], env)).trim()
    const id = this.uuid ?? await readId(this.env)
    if (!uuidPattern.test(id)) throw new Error('Cannot identify the selected OCR GPU')
    const index = (await this.call('nvidia-smi', [`--id=${id}`, '--query-gpu=index', '--format=csv,noheader,nounits'], this.env)).trim()
    if (!/^\d+$/.test(index)) throw new Error('Cannot resolve the OCR GPU index')
    const env = { ...this.env, CUDA_VISIBLE_DEVICES: index, CUDA_DEVICE_ORDER: 'PCI_BUS_ID' }
    if ((await readId(env)).toLowerCase() !== id.toLowerCase()) throw new Error('The OCR GPU index does not match the selected CUDA device')
    return env
  }

  async freeMiB(): Promise<number> {
    const visible = this.env.CUDA_VISIBLE_DEVICES ?? this.env.NVIDIA_VISIBLE_DEVICES
    if (visible !== undefined && ['', '-1', 'none', 'void'].includes(visible.split(',')[0]!.trim())) throw new Error('No CUDA device is visible')
    const id = this.uuid ?? (await this.call(this.python, ['-I', '-S', '-c', identity], this.env)).trim()
    if (!uuidPattern.test(id)) throw new Error('Cannot identify logical CUDA device zero')
    const reply = (await this.call('nvidia-smi', [`--id=${id}`, '--query-gpu=uuid,memory.free', '--format=csv,noheader,nounits'], this.env)).trim()
    const [actual, free, ...extra] = reply.split(',').map(part => part.trim())
    if (extra.length || actual?.toLowerCase() !== id.toLowerCase() || !free || !/^\d+$/.test(free) || !Number.isSafeInteger(Number(free))) {
      throw new Error('Cannot verify free memory on the selected CUDA device')
    }
    this.uuid = id
    return Number(free)
  }
}
