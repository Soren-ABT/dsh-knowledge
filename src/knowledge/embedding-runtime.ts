import { createHash } from 'node:crypto'
import { createReadStream, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { KnowledgeConfig } from './types.js'

/** Keep the inference binding on the service which owns these workers. */
export interface EmbeddingRuntime {
  readonly identity: string
  readonly settings: string
  readonly unchanged: () => boolean
  readonly embed: (texts: readonly string[], priority: 'query' | 'bulk', signal?: AbortSignal) => Promise<number[][]>
}

export function runtimeSettings(config: KnowledgeConfig): string {
  return JSON.stringify([
    config.embeddingProvider, config.embeddingModel.trim(), config.localEmbeddingDevice,
    config.localEmbeddingLanes, config.localEmbeddingCpuInstances, config.localEmbeddingCpuThreads,
    config.localEmbeddingCpuReserve, config.localEmbeddingMainGpu, config.localEmbeddingMainGpuMinFreeMiB,
    config.ovModelDir, config.ovPython, config.localModelCacheDir,
  ])
}

const digests = new Map<string, string>()
function inventory(roots: readonly string[]) {
  return roots.flatMap(root => {
    let names: string[]
    try { names = readdirSync(root) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    return names.filter(name => /\.(?:safetensors|bin|xml|json|txt|model|vocab|tiktoken)$/i.test(name)).sort().flatMap(name => {
      const path = join(root, name)
      const info = statSync(path, { bigint: true })
      if (!info.isFile()) return []
      return [{ path, stamp: [path, info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join('\0') }]
    })
  })
}

/** Stream large weight files once per immutable revision. Never hold an
 * extra model in memory. The cheap stat pass also detects symlink swaps. */
export async function fingerprintRuntime(config: KnowledgeConfig, roots: readonly string[]) {
  const settings = runtimeSettings(config)
  const files = inventory(roots)
  const revision = JSON.stringify(files)
  const unchanged = () => JSON.stringify(inventory(roots)) === revision
  const hash = createHash('sha256').update(settings)
  for (const { path, stamp } of files) {
    let digest = digests.get(stamp)
    if (!digest) {
      const file = createHash('sha256')
      for await (const bytes of createReadStream(path, { highWaterMark: 2 ** 20 })) file.update(bytes)
      digest = file.digest('hex')
      if (digests.size >= 256) digests.clear()
      digests.set(stamp, digest)
    }
    hash.update(JSON.stringify([path, digest]))
  }
  if (!unchanged()) throw new Error('Embedding files changed while the local runtime was opening')
  return { identity: hash.digest('hex'), settings, unchanged }
}
