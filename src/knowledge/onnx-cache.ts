import { stat } from 'node:fs/promises'
import { join } from 'node:path'

async function nonemptyFile(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => undefined)
  return !!info?.isFile() && info.size > 0
}

/** The installer, runtime fingerprint and child loader must agree on readiness.
 * The staged load still verifies that the weights and tokenizer actually work. */
export async function hasOnnxArtifacts(root: string): Promise<boolean> {
  // The pinned Transformers.js feature-extraction pipeline selects q8
  // and reads both tokenizer files. Metadata alone cannot tokenize a query.
  const required = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx']
  return (await Promise.all(required.map(name => nonemptyFile(join(root, name))))).every(Boolean)
}
