import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { LOCAL_MODEL_RUNTIME } from './local-model-runtime.js'

const EMBEDDING_READY_FILE = '.dsh-embedding-ready.json'

/** Persistent evidence that a local embedding model was opened in the
 * isolated runtime and produced a validated vector. */
export interface LocalEmbeddingReadiness {
  readonly schemaVersion: 1
  readonly modelId: string
  readonly fingerprint: string
  readonly dimensions: number
  readonly validatedAt: number
  readonly runtime: typeof LOCAL_MODEL_RUNTIME & { readonly node: string }
}

function embeddingReadinessPath(root: string): string {
  return join(root, EMBEDDING_READY_FILE)
}

export async function localModelFingerprint(root: string): Promise<string | undefined> {
  const files: Array<{ path: string; size: number; mtimeMs: number }> = []
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === EMBEDDING_READY_FILE || entry.name.startsWith(EMBEDDING_READY_FILE + '.tmp-')) continue
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile()) {
        const metadata = await stat(path)
        files.push({
          path: path.slice(root.length + 1).replaceAll('\\', '/'),
          size: metadata.size,
          mtimeMs: Math.trunc(metadata.mtimeMs),
        })
      }
    }
  }
  try {
    await walk(root)
    files.sort((a, b) => a.path.localeCompare(b.path))
    return createHash('sha256').update(JSON.stringify(files)).digest('hex')
  } catch {
    return undefined
  }
}

export async function readEmbeddingReadiness(cacheDir: string, modelId: string): Promise<LocalEmbeddingReadiness | undefined> {
  try {
    const root = join(cacheDir, modelId)
    const record = JSON.parse(await readFile(embeddingReadinessPath(root), 'utf8')) as Partial<LocalEmbeddingReadiness>
    const dimensions = record.dimensions
    if (record.schemaVersion !== 1 || record.modelId !== modelId || !Number.isInteger(dimensions) || dimensions === undefined || dimensions <= 0
      || typeof record.fingerprint !== 'string' || typeof record.validatedAt !== 'number' || typeof record.runtime?.node !== 'string'
      || record.runtime.transformers !== LOCAL_MODEL_RUNTIME.transformers || record.runtime.onnxruntime !== LOCAL_MODEL_RUNTIME.onnxruntime) return undefined
    const fingerprint = await localModelFingerprint(root)
    return fingerprint !== undefined && fingerprint === record.fingerprint ? record as LocalEmbeddingReadiness : undefined
  } catch {
    return undefined
  }
}

async function writeEmbeddingReadiness(root: string, modelId: string, dimensions: number, expectedFingerprint?: string): Promise<void> {
  const fingerprint = await localModelFingerprint(root)
  if (expectedFingerprint !== undefined && expectedFingerprint !== fingerprint) {
    throw new Error('Local embedding files changed during validation. Run the self-test again.')
  }
  if (fingerprint === undefined || dimensions <= 0) return
  const record: LocalEmbeddingReadiness = {
    schemaVersion: 1,
    modelId,
    fingerprint,
    dimensions,
    validatedAt: Date.now(),
    runtime: { node: process.versions.node, ...LOCAL_MODEL_RUNTIME },
  }
  const destination = embeddingReadinessPath(root)
  const temporary = `${destination}.tmp-${randomUUID()}`
  try {
    await writeFile(temporary, `${JSON.stringify(record)}\n`, { flag: 'wx' })
    await rename(temporary, destination)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

export async function isDownloadedAt(modelRoot: string): Promise<boolean> {
  const nonempty = (path: string) => lstat(path).then(info => info.isFile() && info.size > 0, () => false)
  try {
    const [config, onnxEntries, ...tokenizers] = await Promise.all([
      nonempty(join(modelRoot, 'config.json')),
      readdir(join(modelRoot, 'onnx'), { withFileTypes: true }),
      nonempty(join(modelRoot, 'tokenizer.json')),
      nonempty(join(modelRoot, 'vocab.txt')),
      nonempty(join(modelRoot, 'spiece.model')),
    ])
    // Tokenizer settings alone do not constitute a vocabulary.
    if (!config || !tokenizers.some(Boolean)) return false
    for (const entry of onnxEntries) {
      if (entry.isFile() && entry.name.endsWith('.onnx') && await nonempty(join(modelRoot, 'onnx', entry.name))) return true
    }
    return false
  } catch {
    return false
  }
}


/** Share one filesystem fingerprint + atomic write per loaded session. An
 * explicit probe always revalidates. A new cache root never inherits a marker. */
export class EmbeddingReadinessWriter {
  private current?: { root: string; dimensions: number; promise: Promise<void> }
  private tail = Promise.resolve()

  publish(cacheDir: string, modelId: string, dimensions: number, expectedFingerprint?: string): Promise<void> {
    const root = join(cacheDir, modelId)
    if (expectedFingerprint === undefined && this.current?.root === root && this.current.dimensions === dimensions) return this.current.promise
    const promise = this.tail.then(() => writeEmbeddingReadiness(root, modelId, dimensions, expectedFingerprint))
    this.current = { root, dimensions, promise }
    this.tail = promise.catch(() => {
      if (this.current?.promise === promise) this.current = undefined
    })
    return promise
  }

  reset(): Promise<void> {
    this.current = undefined
    return this.tail
  }
}
