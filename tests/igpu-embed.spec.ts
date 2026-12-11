import { describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { WorkerLines } from '../src/knowledge/worker-lines.js'
import { IgpuEmbedder } from '../src/knowledge/igpu-embed.js'

const worker = fileURLToPath(new URL('./fixtures/fake-igpu-worker.mjs', import.meta.url))

describe('IgpuEmbedder child generations', () => {
  it('caps fragmented protocol lines by UTF-8 byte count', () => {
    const reader = new WorkerLines(5)
    const result: string[] = []
    reader.feed('ab\n好', line => result.push(line))
    reader.feed('ab\n', line => result.push(line))
    expect(result).toEqual(['ab', '好ab'])
    expect(() => reader.feed('好好', () => {})).toThrow('size limit')
  })

  it.each(['null', 'slow'])('retires a broken single-device worker after %s', async text => {
    const embedder = new IgpuEmbedder({ python: process.execPath, modelDir: '.', workerPath: worker, device: 'cpu', timeoutMs: 1500 })
    try {
      await expect(embedder.embed([text])).rejects.toThrow(/envelope|timed out/)
      expect(embedder.generation).toBeUndefined()
      expect(await embedder.embed(['fast'])).toHaveLength(1)
    } finally { await embedder.dispose() }
  })

  it('decodes row-major FP32 results and replaces a worker that truncated its reply', async () => {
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
