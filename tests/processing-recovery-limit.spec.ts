import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ArtifactRepository } from '../src/knowledge/artifacts.js'
import { processDocumentFile, processorFingerprint } from '../src/knowledge/document-processing.js'
import { ProcessorError } from '../src/knowledge/processor-transport.js'
import type { KnowledgeConfig } from '../src/knowledge/types.js'

const parse = vi.hoisted(() => vi.fn())
const local = vi.hoisted(() => vi.fn())
vi.mock('../src/knowledge/mineru-local.js', () => ({ extractWithMineruLocal: local }))
vi.mock('../src/knowledge/parse.js', () => ({
  extensionOf: (name: string) => name.split('.').at(-1), parseDocumentBuffer: parse,
}))
const config = { documentProcessorProvider: 'builtin', imageCaptionProvider: 'off' } as KnowledgeConfig
const bytes = new TextEncoder().encode('local source')
beforeEach(() => { parse.mockReset().mockResolvedValue('complete local text'); local.mockReset() })

async function interrupted(startupAttempts: number, artifacts = new ArtifactRepository()) {
  await artifacts.saveJob({
    version: 1, baseId: 'base', documentId: 'document', state: 'running',
    sourceHash: createHash('sha256').update(bytes).digest('hex'), fingerprint: processorFingerprint(config),
    progress: { stage: 'parsing' }, updatedAt: 1, startupAttempts,
  })
  return { artifacts, baseId: 'base', documentId: 'document', fileName: 'scan.pdf', bytes, config }
}

describe('bounded automatic startup recovery (#37)', () => {
  it('keeps the last retry across repeated cooperative shutdowns and disk reopens', async () => {
    const root = await mkdtemp(join(tmpdir(), 'knowledge-restart-'))
    try {
      const input = await interrupted(2, new ArtifactRepository(root))
      for (let i = 0; i < 4; i++) {
        const controller = new AbortController()
        const artifacts = new ArtifactRepository(root)
        parse.mockImplementationOnce(async () => {
          expect(await artifacts.getJob('base', 'document')).toMatchObject({ state: 'running', startupAttempts: 3 })
          controller.abort()
          controller.signal.throwIfAborted()
        })
        await expect(processDocumentFile({ ...input, artifacts, resume: true, signal: controller.signal }))
          .rejects.toMatchObject({ name: 'AbortError' })
        expect(await new ArtifactRepository(root).getJob('base', 'document'))
          .toMatchObject({ state: 'canceled', startupAttempts: 2 })
      }
      const artifacts = new ArtifactRepository(root)
      await expect(processDocumentFile({ ...input, artifacts, resume: true })).resolves.toMatchObject({ text: 'complete local text' })
      expect(await artifacts.getJob('base', 'document')).toMatchObject({ state: 'completed', startupAttempts: 3 })
    } finally {
      await rm(root, { force: true, recursive: true })
    }
  })

  it.each(['timeout', 'independent abort'])('counts a %s even when it looks like cancellation', async reason => {
    const input = await interrupted(2)
    const controller = new AbortController()
    const error = reason === 'timeout' ? new ProcessorError('timeout', 'time budget') : new DOMException('processor', 'AbortError')
    parse.mockImplementationOnce(() => {
      if (reason === 'timeout') controller.abort(error)
      throw error
    })
    await expect(processDocumentFile({ ...input, resume: true, signal: controller.signal })).rejects.toBe(error)
    expect(await input.artifacts.getJob('base', 'document')).toMatchObject({ startupAttempts: 3 })
    await expect(processDocumentFile({ ...input, resume: true })).rejects.toMatchObject({ code: 'recovery_limit_reached' })
    expect(parse).toHaveBeenCalledTimes(1)
  })

  it('keeps a real failure when shutdown and crash arrive together', async () => {
    const input = await interrupted(2)
    const controller = new AbortController()
    parse.mockImplementationOnce(() => {
      controller.abort()
      throw new ProcessorError('ocr_process_crash', 'worker died')
    })
    await expect(processDocumentFile({ ...input, resume: true, signal: controller.signal }))
      .rejects.toMatchObject({ code: 'ocr_process_crash' })
    expect(await input.artifacts.getJob('base', 'document')).toMatchObject({ startupAttempts: 3, errorCode: 'ocr_process_crash' })
  })

  it.each(['running', 'canceled'] as const)('distinguishes a %s MinerU id from an untracked submission', async state => {
    const input = await interrupted(2)
    const settings = { ...config, documentProcessorProvider: 'mineru-local' } as const
    const job = (await input.artifacts.getJob('base', 'document'))!
    await input.artifacts.saveJob({
      ...job, state, fingerprint: processorFingerprint(settings), progress: { stage: 'parsing', jobId: 'previous' },
    })
    const controller = new AbortController()
    local.mockImplementationOnce(async (_bytes, _name, _settings, options) => {
      const live = state === 'running' ? 'previous' : undefined
      expect(options.resumeJobId).toBe(live)
      expect((await input.artifacts.getJob('base', 'document'))?.progress.jobId).toBe(live)
      options.onProgress({ stage: 'canceled' })
      controller.abort()
      throw new DOMException('canceled', 'AbortError')
    })
    await expect(processDocumentFile({ ...input, config: settings, resume: true, signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' })
    const saved = await input.artifacts.getJob('base', 'document')
    expect(saved?.startupAttempts).toBe(state === 'running' ? 2 : 3)
    expect(saved?.progress.jobId).toBe(state === 'running' ? 'previous' : undefined)
    expect(parse).not.toHaveBeenCalled()
  })

  it('does not resubmit an unknown job if shutdown races the response', async () => {
    const input = await interrupted(2)
    const controller = new AbortController()
    const settings = { ...config, documentProcessorProvider: 'mineru-local' } as const
    local.mockImplementationOnce(() => {
      controller.abort()
      throw new ProcessorError('submission_unknown', 'disconnected')
    })
    await expect(processDocumentFile({ ...input, config: settings, resume: true, signal: controller.signal }))
      .rejects.toMatchObject({ code: 'submission_unknown' })
    await expect(processDocumentFile({ ...input, config: settings, resume: true }))
      .rejects.toMatchObject({ code: 'submission_unknown' })
    expect(local).toHaveBeenCalledTimes(1)
    expect(parse).not.toHaveBeenCalled()
  })

  it('stops after three interrupted startup attempts without starting the parser', async () => {
    const input = await interrupted(3)
    await expect(processDocumentFile({ ...input, resume: true })).rejects.toMatchObject({ code: 'recovery_limit_reached' })
    expect(parse).not.toHaveBeenCalled()
    expect(await input.artifacts.getJob('base', 'document')).toMatchObject({ state: 'failed', startupAttempts: 3, errorCode: 'recovery_limit_reached' })
    await expect(processDocumentFile({ ...input, resume: true })).rejects.toMatchObject({ code: 'recovery_limit_reached' })
    expect(parse).not.toHaveBeenCalled()
  })

  it('persists the next attempt before invoking a potentially crashing parser', async () => {
    const input = await interrupted(2)
    parse.mockImplementationOnce(async () => {
      expect(await input.artifacts.getJob('base', 'document')).toMatchObject({ state: 'running', startupAttempts: 3 })
      throw Object.assign(new Error('OCR child died'), { code: 'ocr_process_crash' })
    })
    await expect(processDocumentFile({ ...input, resume: true })).rejects.toMatchObject({ code: 'ocr_process_crash' })
    expect(await input.artifacts.getJob('base', 'document')).toMatchObject({ state: 'failed', startupAttempts: 3 })
  })

  it('lets a manual rebuild reset the recovery breaker and retain a complete artifact', async () => {
    const input = await interrupted(3)
    const result = await processDocumentFile(input)
    expect(result.text).toBe('complete local text')
    expect(await input.artifacts.getJob('base', 'document')).toMatchObject({ state: 'completed', startupAttempts: 0 })
  })

  it('does not carry old failure counts to a changed source', async () => {
    const input = await interrupted(3)
    const result = await processDocumentFile({ ...input, bytes: new TextEncoder().encode('replacement source'), resume: true })
    expect(result.text).toBe('complete local text')
    expect(await input.artifacts.getJob('base', 'document')).toMatchObject({ state: 'completed', startupAttempts: 1 })
  })
})
