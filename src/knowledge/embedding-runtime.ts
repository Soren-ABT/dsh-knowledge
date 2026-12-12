import { createHash } from 'node:crypto'
import { createReadStream, readdirSync, statSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import { resolveModelCacheDir } from './model-cache.js'
import { LOCAL_MODEL_RUNTIME } from './local-model-runtime.js'
import { DEFAULT_LOCAL_MODEL } from './embed.js'
import type { KnowledgeConfig } from './types.js'

/** Keep the inference binding on the service which owns these workers. */
export interface EmbeddingRuntime {
  readonly identity: string
  readonly sharedIdentity?: string
  readonly settings: string
  readonly unchanged: () => boolean
  readonly embed: (texts: readonly string[], priority: 'query' | 'bulk', signal?: AbortSignal) => Promise<number[][]>
}

export function effectiveEmbeddingModel(config: Pick<KnowledgeConfig, 'embeddingProvider' | 'embeddingModel'>): string {
  return config.embeddingModel.trim() || (config.embeddingProvider === 'local' ? DEFAULT_LOCAL_MODEL : '')
}

export function hasValidEmbeddingNorm(vector: readonly number[]): boolean {
  let squared = 0
  for (const value of vector) {
    if (!Number.isFinite(value)) return false
    squared += value * value
  }
  return squared > 0 && Number.isFinite(squared)
}

export function runtimeSettings(config: KnowledgeConfig): string {
  return JSON.stringify([
    config.embeddingProvider, effectiveEmbeddingModel(config), config.localEmbeddingDevice,
    config.localEmbeddingLanes, config.localEmbeddingCpuInstances, config.localEmbeddingCpuThreads,
    config.localEmbeddingCpuReserve, config.localEmbeddingMainGpu, config.localEmbeddingMainGpuMinFreeMiB,
    config.ovModelDir, config.ovPython,
  ])
}

const digests = new Map<string, string>()
function inventory(roots: readonly string[], onnx = false, cudaRoot?: string) {
  let alternatives = 0
  return roots.flatMap(root => {
    let names: string[]
    try { names = readdirSync(root) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const entries = names.filter(name => !name.startsWith('.') && ((onnx && basename(root) === 'onnx') || /\.(?:safetensors|bin|xml|json|txt|model|vocab|tiktoken)$/i.test(name))).sort().flatMap(name => {
      const path = join(root, name)
      const info = statSync(path, { bigint: true })
      if (!info.isFile()) return []
      return [{ path, stamp: [path, info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join('\0') }]
    })
    const role = root === roots[0] ? 'primary' : root === cudaRoot ? 'cuda' : onnx ? 'onnx' : `alternative-${alternatives}`
    if (entries.length && !onnx && root !== roots[0] && root !== cudaRoot) alternatives++
    return entries.map(entry => ({ ...entry, role }))
  })
}

/** Stream large weight files once per immutable revision. Never hold an
 * extra model in memory. The cheap stat pass also detects symlink swaps. */
export async function fingerprintRuntime(config: KnowledgeConfig, roots: readonly string[], onnx = false, signal?: AbortSignal, cudaRoot?: string) {
  signal?.throwIfAborted()
  const settings = runtimeSettings(config)
  const files = inventory(roots, onnx, cudaRoot)
  if (onnx && (!files.some(f => f.path.endsWith('.onnx')) || !files.some(f => basename(f.path) === 'config.json')
    || !files.some(f => /^(tokenizer(?:_config)?\.json|vocab\.(?:json|txt)|spiece\.model)$/.test(basename(f.path))))) return undefined
  const revision = JSON.stringify(files)
  const unchanged = () => { try { return JSON.stringify(inventory(roots, onnx, cudaRoot)) === revision } catch { return false } }
  // Worker topology controls scheduling, not the meaning of an embedding.
  // Bind the encoder to the model, tokenizer and exact inference artifacts.
  const hash = createHash('sha256').update(JSON.stringify([config.embeddingProvider, config.embeddingModel.trim() || DEFAULT_LOCAL_MODEL]))
  if (onnx) hash.update(JSON.stringify(['onnx-q8-normalized-v1', LOCAL_MODEL_RUNTIME]))
  const shared = hash.copy()
  const legacy = onnx ? undefined : hash.copy()
  if (!onnx) hash.update('accelerator-artifacts-v2')
  for (const { path, stamp, role } of files) {
    let digest = digests.get(stamp)
    if (!digest) {
      const file = createHash('sha256')
      for await (const bytes of createReadStream(path, { highWaterMark: 2 ** 20, signal })) file.update(bytes)
      digest = file.digest('hex')
      if (digests.size >= 256) digests.clear()
      digests.set(stamp, digest)
    }
    hash.update(JSON.stringify(onnx ? [relative(roots[0]!, path).split(sep).join('/'), digest] : [role, basename(path), digest]))
    legacy?.update(JSON.stringify([path, digest]))
    // The primary OpenVINO model and tokenizer must be identical even
    // when only one benchmark arm also has alternative CUDA weights.
    if (roots[0] && join(roots[0], basename(path)) === path) shared.update(JSON.stringify([basename(path), digest]))
  }
  if (!unchanged()) throw new Error('Embedding files changed while the local runtime was opening')
  return { identity: hash.digest('hex'), legacyIdentity: legacy?.digest('hex'), sharedIdentity: shared.digest('hex'), settings, unchanged }
}

export function cpuModelLocation(config: KnowledgeConfig): { root: string; cache: string; model: string } {
  const model = config.embeddingModel.trim() || DEFAULT_LOCAL_MODEL
  if (model.length > 200 || model.includes('..') || !/^[\w-][\w.-]*(?:\/[\w-][\w.-]*)?$/.test(model)) throw new Error('Invalid local embedding model ID')
  const cache = resolveModelCacheDir(config.localModelCacheDir)
  return { model, cache, root: join(cache, model) }
}

/** Canonicalize the public endpoint. Never persist credentials with a chunk. */
export function encoderEndpoint(config: KnowledgeConfig): string {
  const raw = config.embeddingBaseUrl.trim() || (config.embeddingProvider === 'ollama' ? 'http://127.0.0.1:11434' : '')
  let address = raw
  try {
    const url = new URL(raw)
    url.username = url.password = url.hash = ''
    url.pathname = url.pathname.replace(/\/+$/, '')
    url.searchParams.sort()
    address = url.href
  } catch { /* Invalid endpoints cannot embed. Still isolate their cache. */ }
  return createHash('sha256').update(address).digest('hex')
}

export class EmbeddingChangedError extends Error {
  constructor() { super('Embedding files changed. Reopen the runtime and rebuild the affected documents.') }
}

/** The tag is shared by checkpoint reuse, query routing and publication. */
export function embeddingKey(config: KnowledgeConfig, runtime?: EmbeddingRuntime): string | undefined {
  if (config.embeddingProvider === 'none') return undefined
  const model = effectiveEmbeddingModel(config)
  if (!model) return undefined
  if (config.embeddingProvider !== 'local') return `${config.embeddingProvider}:${model}@${encoderEndpoint(config)}`
  if (runtime && !runtime.unchanged()) throw new EmbeddingChangedError()
  return runtime ? `local:${model}@${runtime.identity}` : undefined
}
