/**
 * Issue #95: ONNX Runtime's BFC arena can ask for a 2 GiB aligned block, which
 * Electron's PartitionAlloc cannot satisfy and traps the process (SIGTRAP)
 * before any JS fallback can run. Every local model load must disable the CPU
 * arena; the real crash is native and environment-specific, so this guards the
 * wiring that prevents it.
 */
import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { LOCAL_SESSION_OPTIONS } from '../src/knowledge/local-session-options.js'

describe('local ONNX session options (issue #95)', () => {
  it('disables the CPU memory arena', () => {
    expect(LOCAL_SESSION_OPTIONS).toEqual({ enableCpuMemArena: false })
  })

  for (const file of ['embed-worker.ts', 'rerank-process.ts']) {
    it(`wires session options into every model load in ${file}`, async () => {
      const source = await readFile(new URL(`../src/knowledge/${file}`, import.meta.url), 'utf8')
      const loads = source.match(/(?:tf\.pipeline|AutoModel\.from_pretrained)\(/g) ?? []
      const wired = source.match(/session_options: LOCAL_SESSION_OPTIONS/g) ?? []
      expect(loads.length, file).toBeGreaterThan(0)
      expect(wired.length, `${file}: every local model load must pass session_options`).toBe(loads.length)
    })
  }
})
