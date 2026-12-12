import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

async function nonemptyFile(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => undefined)
  return !!info?.isFile() && info.size > 0
}

/** The installer, runtime fingerprint and child loader must agree on readiness.
 * The staged load still verifies that the weights and tokenizer actually work. */
export async function hasOnnxArtifacts(root: string): Promise<boolean> {
  const weights = join(root, 'onnx')
  const candidates = ['tokenizer.json', 'tokenizer_config.json', 'vocab.txt', 'spiece.model']
  const [config, tokenizers, names] = await Promise.all([
    nonemptyFile(join(root, 'config.json')),
    Promise.all(candidates.map(name => nonemptyFile(join(root, name)))),
    readdir(weights).catch(() => []),
  ])
  if (!config || !tokenizers.some(Boolean)) return false
  for (const name of names) {
    if (name.endsWith('.onnx') && await nonemptyFile(join(weights, name))) return true
  }
  return false
}
