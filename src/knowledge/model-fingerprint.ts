import { createHash } from 'node:crypto'
import { readdir, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'

/** The published readiness format uses relative file names, sizes and whole
 * millisecond modification times. Its own marker does not participate. */
export async function modelArtifactFingerprint(root: string, marker: string, minWeightsBytes = 0): Promise<{ fingerprint: string; complete: boolean }> {
  const entries: Array<{ path: string; size: number; mtimeMs: number }> = []
  let hasConfig = false
  let hasTokenizer = false
  let weightsBytes = 0
  async function walk(dir: string): Promise<void> {
    const children = await readdir(dir, { withFileTypes: true })
    for (const child of children) {
      if (child.name === marker) continue
      const path = join(dir, child.name)
      if (child.isDirectory()) await walk(path)
      else if (child.isFile()) {
        const info = await stat(path)
        const rel = relative(root, path).replaceAll('\\', '/')
        entries.push({ path: rel, size: info.size, mtimeMs: Math.trunc(info.mtimeMs) })
        if (rel === 'config.json') hasConfig = info.size > 0
        if (/tokenizer|vocab|sentencepiece|spiece/i.test(rel)) hasTokenizer ||= info.size > 0
        if (rel.endsWith('.onnx')) weightsBytes += info.size
      }
    }
  }
  try { await walk(root) } catch { return { fingerprint: '', complete: false } }
  entries.sort((a, b) => a.path.localeCompare(b.path))
  const hasWeights = weightsBytes > 0 && weightsBytes >= minWeightsBytes
  return { fingerprint: createHash('sha256').update(JSON.stringify(entries)).digest('hex'), complete: hasConfig && hasTokenizer && hasWeights }
}

export const RERANK_READY_FILE = '.dsh-rerank-ready.json'

/** A persisted readiness record may migrate. A running ONNX session may not. */
export async function rerankArtifactKey(cacheDir: string, modelId: string): Promise<string | undefined> {
  const root = join(cacheDir, modelId)
  const files = await modelArtifactFingerprint(root, RERANK_READY_FILE)
  return files.complete ? JSON.stringify([root, files.fingerprint]) : undefined
}
