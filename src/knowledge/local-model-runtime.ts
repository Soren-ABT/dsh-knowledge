/** Runtime that must validate cached embedding/rerank weights before use.
 * Keep this aligned with the pinned Transformers dependency and its own ONNX
 * runtime (the OCR runtime is a separate dependency/process). */
export const LOCAL_MODEL_RUNTIME = Object.freeze({
  transformers: '4.3.1',
  onnxruntime: '1.30.0',
} as const)

// Explicit process settings override the per-mount automatic budget.
// Zero deliberately opts back into the ONNX runtime's default sizing.
export function onnxThreadOptions(value: string | undefined, automatic?: number) {
  if (!value?.trim() && automatic !== undefined) value = String(automatic)
  if (!value?.trim() || value.trim() === '0') return {}
  if (!/^[1-9]\d{0,2}$/.test(value.trim()) || Number(value) > 256)
    throw new Error('DSH_KNOWLEDGE_ONNX_THREADS must be an integer from 0 to 256')
  return { session_options: { intraOpNumThreads: Number(value) } }
}

// Transformers keeps the remote host on its process-wide environment.
// Capture the original once, before either worker applies a mirror.
const defaultHosts = new WeakMap<object, string | undefined>()
export function applyModelHost(env: { remoteHost?: string }, override?: string): void {
  if (!defaultHosts.has(env)) defaultHosts.set(env, env.remoteHost)
  const host = (override?.trim() || process.env.HF_ENDPOINT?.trim())?.replace(/\/+$/, '') || defaultHosts.get(env)
  if (host === undefined) delete env.remoteHost
  else env.remoteHost = host
}
