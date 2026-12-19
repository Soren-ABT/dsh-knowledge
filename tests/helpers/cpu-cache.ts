import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'

/** Test model inventory for a stubbed inference worker. */
export async function cpuCache(...models: string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'kb-cpu-model-'))
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  for (const model of models) {
    const dir = join(root, model)
    await mkdir(join(dir, 'onnx'), { recursive: true })
    await Promise.all([writeFile(join(dir, 'config.json'), '{}'), writeFile(join(dir, 'tokenizer.json'), '{}'),
      writeFile(join(dir, 'tokenizer_config.json'), '{}'),
      writeFile(join(dir, 'onnx', 'model_quantized.onnx'), 'fixture weights')])
  }
  return root
}
