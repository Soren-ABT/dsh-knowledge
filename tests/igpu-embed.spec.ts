import { describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { IgpuEmbedder } from '../src/knowledge/igpu-embed.js'

const worker = fileURLToPath(new URL('./fixtures/fake-igpu-worker.mjs', import.meta.url))

describe('IgpuEmbedder child generations', () => {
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
