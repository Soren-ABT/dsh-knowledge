import { describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { IgpuEmbedder } from '../src/knowledge/igpu-embed.js'

const worker = fileURLToPath(new URL('./fixtures/fake-igpu-worker.mjs', import.meta.url))

describe('IgpuEmbedder child generations', () => {
  it('decodes row-major FP32 results and rejects truncated replies without losing the worker', async () => {
    const embedder = new IgpuEmbedder({ python: process.execPath, modelDir: '.', workerPath: worker, device: 'cpu' })
    try {
      await expect(embedder.embed(['binary-short'])).rejects.toThrow('payload length')
      expect(await embedder.embed(['binary-1', 'binary-2'])).toEqual([[0.25, 0], [1.25, 0]])
    } finally {
      await embedder.dispose()
    }
  })

  it('ignores a superseded child exit after a replacement spawned', async () => {
    const embedder = new IgpuEmbedder({
      python: process.execPath,
      modelDir: '.',
      workerPath: worker,
      device: 'cpu',
      timeoutMs: 10_000,
    })
    try {
      const slow = embedder.embed(['slow'])
      // Give the first worker time to start, then kill it and start a new one.
      await new Promise(resolve => setTimeout(resolve, 150))
      embedder.interrupt('preempted by test')
      await expect(slow).rejects.toThrow('preempted by test')
      const vectors = await embedder.embed(['fast'])
      expect(vectors).toHaveLength(1)
      expect(vectors[0]).toHaveLength(1024)
    } finally {
      await embedder.dispose()
    }
  })
})
