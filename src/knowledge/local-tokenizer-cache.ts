/** Shared disk format, independent of the download manager and DSH host.
 * A single atomic marker selects a complete pair of immutable JSON files.
 * The outer directory stays valid as DSH_KNOWLEDGE_TOKENIZER_DIR across updates. */
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { LOCAL_TOKENIZER_RUNTIME } from './local-model-runtime.js'

export const TOKENIZER_MARKER = '.dsh-tokenizer-ready.json'
export const TOKENIZER_MARKER_LIMIT = 4096
export const TOKENIZER_LIMITS = { 'tokenizer.json': 32 * 1024 * 1024, 'tokenizer_config.json': 2 * 1024 * 1024 } as const
export type TokenizerFile = keyof typeof TOKENIZER_LIMITS
export interface TokenizerManifest {
  schemaVersion: 1
  modelId: string
  snapshot: string
  revision?: string
  runtime: string
  validatedAt: number
  files: Record<TokenizerFile, { bytes: number; sha256: string }>
}

export function tokenizerDigest(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

export function parseTokenizerManifest(raw: string, expectedId?: string): TokenizerManifest {
  const invalid = () => new Error('Invalid local tokenizer metadata, download the tokenizer again')
  let marker: TokenizerManifest
  try { marker = JSON.parse(raw) } catch { throw invalid() }
  if (marker?.schemaVersion !== 1 || typeof marker.modelId !== 'string' || (expectedId && marker.modelId !== expectedId)
    || typeof marker.snapshot !== 'string' || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/.test(marker.snapshot)
    || (marker.revision !== undefined && (typeof marker.revision !== 'string' || !/^[a-f\d]{40}$/i.test(marker.revision)))
    || typeof marker.runtime !== 'string' || !Number.isSafeInteger(marker.validatedAt) || marker.validatedAt <= 0) throw invalid()
  for (const name of Object.keys(TOKENIZER_LIMITS) as TokenizerFile[]) {
    const file = marker.files?.[name]
    if (!file || !Number.isSafeInteger(file.bytes) || file.bytes <= 0 || file.bytes > TOKENIZER_LIMITS[name]
      || typeof file.sha256 !== 'string' || !/^[a-f\d]{64}$/.test(file.sha256)) throw invalid()
  }
  return marker
}

export function requireTokenizerRuntime(marker: TokenizerManifest): void {
  if (marker.runtime !== LOCAL_TOKENIZER_RUNTIME) throw new Error('Tokenizer runtime changed, run the offline self-test')
}

/** Preserve trusted, manually configured Hugging Face directories. For a
 * managed cache only the validated snapshot and its exact bytes may be read. */
export function readConfiguredTokenizer(directory: string): { definition: Record<string, unknown>; config: Record<string, unknown> } {
  const path = join(directory, TOKENIZER_MARKER)
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (info && (!info.isFile() || info.size > TOKENIZER_MARKER_LIMIT)) throw new Error('Invalid local tokenizer metadata')
  const marker = info && parseTokenizerManifest(readFileSync(path, 'utf8'))
  if (marker) {
    requireTokenizerRuntime(marker)
    directory = join(directory, marker.snapshot)
    if (!lstatSync(directory).isDirectory()) throw new Error('Invalid local tokenizer snapshot')
  }
  const read = (name: TokenizerFile) => {
    const file = join(directory, name)
    const expected = marker?.files[name]
    if (expected) {
      const stats = lstatSync(file)
      if (!stats.isFile() || stats.size !== expected.bytes) throw new Error(`Invalid local ${name}`)
    }
    const data = readFileSync(file)
    if (expected && tokenizerDigest(data) !== expected.sha256) throw new Error(`Invalid local ${name} digest`)
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))
  }
  return { definition: read('tokenizer.json'), config: read('tokenizer_config.json') }
}
