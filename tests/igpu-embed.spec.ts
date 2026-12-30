import { ChildShutdown } from '../src/knowledge/child-shutdown.js'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { fileURLToPath } from 'node:url'
import { WorkerLines } from '../src/knowledge/worker-lines.js'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { completeIgpuModel, IgpuEmbedder } from '../src/knowledge/igpu-embed.js'

const worker = fileURLToPath(new URL('./fixtures/fake-igpu-worker.mjs', import.meta.url))

describe('IgpuEmbedder child generations', () => {
  it.each(['close', 'exit'])('retains a worker that missed its shutdown deadline until %s', async event => {
    vi.useFakeTimers()
    try {
      const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: vi.fn(() => true) })
      const handle = child as unknown as ChildProcess
      const stopping = new ChildShutdown('test', 20, 40)
      stopping.observe(handle)
      const first = stopping.stop(handle, 'SIGTERM')
      const rejected = expect(first).rejects.toThrow('exit was not confirmed')
      await vi.advanceTimersByTimeAsync(41)
      await rejected
      expect(stopping.pending).toBe(true)
      expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']])
      const retry = stopping.drain()
      expect(child.kill).toHaveBeenCalledTimes(3)
      child.emit(event)
      await retry
      expect(stopping.pending).toBe(false)
    } finally { vi.useRealTimers() }
  })

  it('distinguishes partial exports from working standalone IR and tokenizer pairs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-ir-inventory-'))
    try {
      await writeFile(join(dir, 'openvino_model.xml'), '<net/>')
      expect(completeIgpuModel(dir)).toBe(false)
      await Promise.all([writeFile(join(dir, 'openvino_model.bin'), 'weights'), writeFile(join(dir, 'tokenizer.json'), '{}'),
        writeFile(join(dir, 'tokenizer_config.json'), JSON.stringify({ tokenizer_class: 'Qwen2Tokenizer' }))])
      expect(completeIgpuModel(dir)).toBe(true)
      await writeFile(join(dir, 'tokenizer_config.json'), '{')
      expect(completeIgpuModel(dir)).toBe(false)
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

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
      expect(embedder.failed).toBe(true)
      expect(await embedder.embed(['fast'])).toHaveLength(1)
      expect(embedder.failed).toBe(false)
    } finally { await embedder.dispose() }
  })

  it('decodes row-major FP32 results and replaces a worker that truncated its reply', async () => {
    const embedder = new IgpuEmbedder({ python: process.execPath, modelDir: '.', workerPath: worker, device: 'cpu' })
    try {
      await expect(embedder.embed(['binary-short'])).rejects.toThrow('payload length')
      await expect(embedder.embed(['binary-nan'])).rejects.toThrow('Invalid embedding worker vectors')
      expect(await embedder.embed(['binary-1', 'binary-2'])).toEqual([[0.25, 0], [1.25, 0]])
    } finally {
      await embedder.dispose()
    }
  })

  it('does not start a new child when parked again during retirement', async () => {
    const embedder = new IgpuEmbedder({ python: process.execPath, modelDir: '.', workerPath: worker, device: 'GPU.1' })
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: vi.fn(() => true) })
    const state = embedder as unknown as { child: ChildProcess; retiring: ChildShutdown }
    state.child = child as unknown as ChildProcess
    state.retiring.observe(state.child)
    try {
      embedder.interrupt('first park')
      const queued = embedder.embed(['fast'])
      embedder.interrupt('second park')
      child.emit('exit')
      await expect(queued).rejects.toThrow(/interrupted/)
      expect(embedder.generation).toBeUndefined()
      await expect(embedder.embed(['fast'])).resolves.toHaveLength(1)
    } finally { await embedder.dispose() }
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
      expect(embedder.failed).toBe(false)
      const vectors = await embedder.embed(['fast'])
      expect(vectors).toHaveLength(1)
      expect(vectors[0]).toHaveLength(1024)
      expect(embedder.status().lastDevice).toBe('CPU')
      embedder.interrupt('park after a successful request')
      expect(embedder.status().lastDevice).toBeUndefined()
      await embedder.embed(['new worker'])
      expect(embedder.status().lastDevice).toBe('CPU')
      const { child } = embedder as unknown as { child: ChildProcess }
      child.kill()
      await vi.waitFor(() => expect(embedder.generation).toBeUndefined())
      expect(embedder.status().lastDevice).toBeUndefined()
    } finally {
      await embedder.dispose()
    }
  })
})
