import { onnxThreadOptions } from './local-model-runtime.js'

/**
 * Electron can trap on the ONNX CPU arena's large aligned allocations before
 * JavaScript can retry a smaller batch (#95). Keep the arena disabled even
 * when an operator opts into ONNX's default thread count.
 */
export const LOCAL_SESSION_OPTIONS = { enableCpuMemArena: false } as const

export function localSessionOptions(cpuThreads?: number) {
  const threads = onnxThreadOptions(process.env.DSH_KNOWLEDGE_ONNX_THREADS, cpuThreads)
  return { ...LOCAL_SESSION_OPTIONS, ...threads.session_options }
}
