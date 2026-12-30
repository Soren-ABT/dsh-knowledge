import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { join } from 'node:path'

/** Runtime that must validate cached embedding/rerank weights before use.
 * Keep this aligned with the pinned Transformers dependency and its own ONNX
 * runtime (the OCR runtime is a separate dependency/process). */
export const LOCAL_MODEL_RUNTIME = Object.freeze({
  transformers: '4.3.1',
  onnxruntime: '1.30.0',
} as const)

/**
 * Immutable pins for the built-in local models: the Hugging Face commit each
 * download must resolve (`revision`) and the SHA-256 of the artifact files
 * the loaders require (`onnx-cache.ts`). Without these, a moved `main`
 * branch or a hostile configured mirror could substitute weights that then
 * load in-process. Custom (operator-registered) models have no pin and keep
 * the previous behavior — registering one is an explicit trust decision.
 */
export interface LocalModelPin {
  readonly revision: string
  readonly files: Readonly<Record<string, string>>
}

export const LOCAL_MODEL_PINS: Readonly<Record<string, LocalModelPin>> = Object.freeze({
  'onnx-community/Qwen3-Embedding-0.6B-ONNX': {
    revision: 'c25a394dd583836952667c12f008335071b3f43d',
    files: {
      'config.json': '66a10929782f3c9a3cd5dec90e2a95c60e05736134a63cd54479eeae80bed175',
      'tokenizer.json': 'def76fb086971c7867b829c23a26261e38d9d74e02139253b38aeb9df8b4b50a',
      'tokenizer_config.json': '977648852447cb6587327ff3205b0a84cf2fc9f05621d6c8e88a497caafab2e1',
      'onnx/model_quantized.onnx': '87cd124e0ef1fd1f223ebc283efccbaeac386d0b08344701c46975d0657b591f',
    },
  },
  'Xenova/bge-small-zh-v1.5': {
    revision: '75c43b069aac4d136ba6bc1122f995fedcfd2781',
    files: {
      'config.json': 'd4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f',
      'tokenizer.json': '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
      'tokenizer_config.json': 'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a',
      'onnx/model_quantized.onnx': '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc',
    },
  },
  'Xenova/bge-small-en-v1.5': {
    revision: 'ea104dacec62c0de699686887e3f920caeb4f3e3',
    files: {
      'config.json': 'fa73f90bf92c8cace1fbcb709626306f2bdbc9ea3e5b5f94b440df9b6aa56350',
      'tokenizer.json': 'd241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66',
      'tokenizer_config.json': '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3',
      'onnx/model_quantized.onnx': '6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4',
    },
  },
  'Xenova/gte-small': {
    revision: '5927d1727bb12db490052a1b33265ad78058de08',
    files: {
      'config.json': '73f82cfb2bab7b9b7da090b2a71dac32f7ca79b12b2824d4caf9ecf0769b44ae',
      'tokenizer.json': 'da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0',
      'tokenizer_config.json': '73687f47b47aedc8bfa8712f7e6616450058f1f1bb3d5e5861f8a92964d2c62a0',
      'onnx/model_quantized.onnx': '18dec105109b6004369799ca4761fb8fb413c64172c02147bcfac186b5c5f6cb',
    },
  },
  'Xenova/multilingual-e5-small': {
    revision: '761b726dd34fb83930e26aab4e9ac3899aa1fa78',
    files: {
      'config.json': 'cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1',
      'tokenizer.json': '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39',
      'tokenizer_config.json': 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b',
      'onnx/model_quantized.onnx': 'f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193',
    },
  },
  'Xenova/bge-reranker-base': {
    revision: '280bcc27a84e0b898c251e06fddb25171bd9b101',
    files: {
      'config.json': 'b6575b9d5be20d6747417c8e20c5a0db1636356e0b6d422d7244c628423c4d4c',
      'tokenizer.json': '48564c5c7d3fa64d85d95e65414a542385f88b0f128fd8d4163fd7a57f2be05c',
      'tokenizer_config.json': 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b',
      'onnx/model_quantized.onnx': 'dd98f3e67837d23210a6b7550c08cced4f61845b940ac45be3565840a10f3244',
    },
  },
})

const localModelPinsByLowerId = new Map(Object.entries(LOCAL_MODEL_PINS).map(([id, pin]) => [id.toLowerCase(), pin]))

/** The immutable pin for a built-in local model id, if one is registered. */
export function localModelPin(modelId: string): LocalModelPin | undefined {
  return localModelPinsByLowerId.get(modelId.trim().toLowerCase())
}

/** Preserve transient I/O errors so a permission or resource failure does
 * not trigger quarantine of an otherwise healthy reranker cache. */
export async function matchesLocalModelPin(path: string, expected: string): Promise<boolean> {
  const hash = createHash('sha256')
  try {
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  return hash.digest('hex') === expected
}

/**
 * Verify a model directory against its pin. No pin (custom
 * operator-registered model) is a no-op. A mismatch — or a pinned file that
 * cannot be read — throws, so the caller can discard the download instead
 * of promoting/keeping substituted weights.
 */
export async function verifyPinnedLocalModelFiles(root: string, modelId: string): Promise<void> {
  const pin = localModelPin(modelId)
  if (pin === undefined) return
  for (const [name, expected] of Object.entries(pin.files)) {
    if (!await matchesLocalModelPin(join(root, name), expected)) {
      throw new Error(`local model ${modelId} failed integrity verification for ${name}; remove the cached model and retry the download`)
    }
  }
}

// Explicit process settings override the per-mount automatic budget.
// Zero deliberately opts back into the ONNX runtime's default sizing.
export function onnxThreadOptions(value: string | undefined, automatic?: number) {
  if (!value?.trim() && automatic !== undefined) value = String(automatic)
  if (!value?.trim() || value.trim() === '0') return {}
  if (!/^[1-9]\d{0,2}$/.test(value.trim()) || Number(value) > 256) {
    throw new Error('DSH_KNOWLEDGE_ONNX_THREADS must be an integer from 0 to 256')
  }
  return { session_options: { intraOpNumThreads: Number(value) } }
}

/**
 * Validate a Hugging Face download endpoint. Weight downloads must never ride
 * plaintext HTTP to a non-loopback host (a MITM could substitute the model),
 * and embedded credentials/query/fragment have no legitimate use here.
 */
export function validateHfEndpoint(configured: string): string {
  let url: URL
  try { url = new URL(configured.trim()) } catch { throw new Error('The Hugging Face download source must be a valid HTTPS URL.') }
  const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if ((!localHttp && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) {
    throw new Error('The Hugging Face download source must use HTTPS and cannot contain credentials, query parameters or fragments.')
  }
  return url.toString().replace(/\/+$/, '')
}

// Transformers keeps the remote host on its process-wide environment.
// Capture the original once, before either worker applies a mirror.
const defaultHosts = new WeakMap<object, string | undefined>()
export function applyModelHost(env: { remoteHost?: string; remotePathTemplate?: string }, override?: string, modelId?: string): void {
  if (!defaultHosts.has(env)) defaultHosts.set(env, env.remoteHost)
  const configured = override?.trim() || process.env.HF_ENDPOINT?.trim()
  const host = configured ? validateHfEndpoint(configured) : defaultHosts.get(env)
  if (host === undefined) delete env.remoteHost
  else env.remoteHost = host
  const revision = modelId && localModelPin(modelId)?.revision
  env.remotePathTemplate = '{model}/resolve/' + (revision || '{revision}') + '/'
}
