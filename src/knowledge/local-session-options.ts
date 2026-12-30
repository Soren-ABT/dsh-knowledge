import { onnxThreadOptions } from './local-model-runtime.js'

/**
 * ONNX Runtime session options shared by the isolated embedding worker and the
 * rerank process.
 *
 * Electron runs the host on Chromium's PartitionAlloc, which caps a single
 * aligned allocation at roughly 2 GiB and traps the process (SIGTRAP / `brk 0`)
 * instead of throwing a catchable JS error. ONNX Runtime's BFC arena grows in
 * large aligned blocks and can request exactly 2 GiB, killing the host before
 * the JS batch-fallback can run. Disabling the CPU memory arena avoids that
 * growth; it only changes the allocator strategy, not numerics (issue #95).
 */
export const LOCAL_SESSION_OPTIONS = { enableCpuMemArena: false } as const

export function localSessionOptions(cpuThreads?: number) {
  const threads = onnxThreadOptions(process.env.DSH_KNOWLEDGE_ONNX_THREADS, cpuThreads)
  return { ...LOCAL_SESSION_OPTIONS, ...threads.session_options }
}
