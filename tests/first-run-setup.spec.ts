import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Config, KnowledgeService } from '../src/knowledge/index.js'
import * as models from '../src/knowledge/localModels.js'
import { Ocr3Installer } from '../src/knowledge/ocr3-installer.js'
import { fakeDomain } from './helpers/memory-kv-table.js'

describe('first launch of the installed bundle', () => {
  let root: string
  let domain: ReturnType<typeof fakeDomain>
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'kb-onboarding-'))
    vi.stubEnv('DSH_HOME', root)
    vi.stubEnv('DSH_KNOWLEDGE_SKIP_STARTUP_DOWNLOADS', '0')
    domain = fakeDomain()
    vi.spyOn(Ocr3Installer.prototype, 'supported', 'get').mockReturnValue(true)
    vi.spyOn(Ocr3Installer.prototype, 'status').mockReturnValue({ state: 'idle' } as never)
    vi.spyOn(Ocr3Installer.prototype, 'install').mockReturnValue({ state: 'downloading' } as never)
    vi.spyOn(models, 'listLocalModels').mockResolvedValue([
      { id: 'onnx-community/Qwen3-Embedding-0.6B-ONNX', kind: 'embedding', status: 'not_downloaded' },
      { id: 'Xenova/bge-reranker-base', kind: 'reranking', status: 'not_downloaded' },
    ] as never)
    vi.spyOn(models, 'downloadLocalModel').mockResolvedValue({} as never)
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })

  async function start(autoInstallOcr = true) {
    const ctx = new Context()
    ctx.provide('webServer', { register: () => () => {} })
    ctx.provide('storageDomain', { open: async () => domain })
    try {
      await ctx.plugin(KnowledgeService, { ...Config({} as Config),
        autoInstallOcr, embeddingProvider: 'local', embeddingModel: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
        chunkStorePath: join(root, 'library.sqlite'), rerankModel: 'local:Xenova/bge-reranker-base',
      })
      await ctx.knowledge.whenReady()
      await new Promise<void>(resolve => setImmediate(resolve))
    } finally { await ctx.fiber.dispose() }
  }

  it('starts OCR once and tries the reranker even when the encoder download fails', async () => {
    vi.mocked(models.downloadLocalModel).mockRejectedValueOnce(new Error('offline'))
    await start()
    expect(vi.mocked(models.downloadLocalModel).mock.calls.map(call => call[0])).toEqual([
      'onnx-community/Qwen3-Embedding-0.6B-ONNX', 'Xenova/bge-reranker-base',
    ])
    expect(Ocr3Installer.prototype.install).toHaveBeenCalledOnce()
    await start()
    expect(Ocr3Installer.prototype.install).toHaveBeenCalledOnce()
  })

  it('allows an offline first start and never forces OCR on an existing library', async () => {
    vi.stubEnv('DSH_KNOWLEDGE_SKIP_STARTUP_DOWNLOADS', '1')
    await start()
    expect(models.downloadLocalModel).not.toHaveBeenCalled()
    vi.stubEnv('DSH_KNOWLEDGE_SKIP_STARTUP_DOWNLOADS', '0')
    await start()
    expect(Ocr3Installer.prototype.install).not.toHaveBeenCalled()
  })

  it.each(['installed', 'unsupported', 'disabled'])('skips automatic OCR when %s', async reason => {
    if (reason === 'installed') vi.mocked(Ocr3Installer.prototype.status).mockReturnValue({ state: 'ready' } as never)
    if (reason === 'unsupported') vi.spyOn(Ocr3Installer.prototype, 'supported', 'get').mockReturnValue(false)
    await start(reason !== 'disabled')
    expect(Ocr3Installer.prototype.install).not.toHaveBeenCalled()
  })
})
