import { lstatSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface Kernel {
  (first: Float32Array, query: Float32Array, output: Float64Array, ...rest: Float32Array[]): Float64Array | undefined
  readonly maxPages?: number
  readonly screen?: (first: Float32Array, query: Float32Array, output: Float64Array,
    cutoff: number, queryNorm: number, ...rest: Float32Array[]) => Float64Array | undefined
}

let loaded: Kernel | null | undefined

/** Only the sidecar built next to the knowledge module. No path from a
 * database, configuration, environment variable or working directory. */
export function backend(): Kernel | undefined {
  if (process.env.DSH_KNOWLEDGE_NATIVE_VECTOR !== '1') return
  if (loaded === undefined) {
    loaded = null
    if (process.arch !== 'x64' || process.versions.electron
      || (process.platform !== 'linux' && (process.platform !== 'win32' || basename(process.execPath).toLowerCase() !== 'node.exe'))) return
    try {
      const file = fileURLToPath(new URL('./vector-native.node', import.meta.url))
      if (!lstatSync(file).isFile()) return
      const fn = createRequire(import.meta.url)(file)
      if (typeof fn === 'function') loaded = fn
    } catch { /* optional binary absent, incompatible or disabled */ }
  }
  return loaded ?? undefined
}
