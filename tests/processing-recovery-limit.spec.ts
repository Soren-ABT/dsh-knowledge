import { chunkParsedDocument } from '../src/knowledge/structured-chunk.js'
import JSZip from 'jszip'
import { latch } from './helpers/latch.js'
import { ProcessingGate } from '../src/knowledge/processing-gate.js'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { ArtifactRepository } from '../src/knowledge/artifacts.js'
import { processDocumentFile, processorFingerprint } from '../src/knowledge/document-processing.js'
import type { KnowledgeConfig } from '../src/knowledge/types.js'

const parse = vi.hoisted(() => vi.fn())
const inflate = vi.hoisted(() => vi.fn())
vi.mock('../src/knowledge/parse.js', () => ({
  extensionOf: (name: string) => name.split('.').at(-1), parseDocumentBuffer: parse, readZipEntryText: inflate,
}))
const config = { documentProcessorProvider: 'builtin', imageCaptionProvider: 'off' } as KnowledgeConfig
const bytes = new TextEncoder().encode('local source')
beforeEach(() => { parse.mockReset().mockResolvedValue('complete local text') })

async function interrupted(startupAttempts: number) {
  const artifacts = new ArtifactRepository()
  await artifacts.saveJob({
    version: 1, baseId: 'base', documentId: 'document', state: 'running',
    sourceHash: createHash('sha256').update(bytes).digest('hex'), fingerprint: processorFingerprint(config),
    progress: { stage: 'parsing' }, updatedAt: 1, startupAttempts,
  })
  return { artifacts, baseId: 'base', documentId: 'document', fileName: 'scan.pdf', bytes, config }
}

describe('bounded automatic startup recovery (#37)', () => {
  it.each(['mineru', 'mineru-local'] as const)('holds an accepted %s submission after a gateway timeout, even under a fresh document ID', async provider => {
    const input = await interrupted(0)
    const host = 'http://127.0.0.1'
    const config = { ...input.config, documentProcessorProvider: provider, mineruLocalUrl: host,
      mineruApiKey: 'fixture', mineruApiHost: host, mineruTier: 'basic' as const }
    const args = { ...input, config, sourceIdentity: 'gateway-source' }
    const accepted: string[] = []
    const post = vi.spyOn(globalThis, 'fetch').mockImplementation(async target => {
      const path = new URL(String(target)).pathname
      if (path === '/v1/health') return Response.json({ status: 'ok', version: '4.0.6', features: { sources: ['file_id'], output_formats: ['zip'] } })
      if (path === '/v1/tiers') return Response.json({ object: 'list', data: [{ id: 'basic' }] })
      if (path === '/v1/uploads') return Response.json({ id: 'upload', status: 'completed', file: { id: 'file', bytes: bytes.length, purpose: 'parse' } })
      accepted.push(path)
      return new Response(null, { status: 504 })
    })
    try {
      await expect(processDocumentFile(args)).rejects.toMatchObject({ code: 'submission_unknown' })
      await expect(processDocumentFile({ ...args, documentId: 'rescan' })).rejects.toMatchObject({ code: 'submission_unknown' })
      const endpoint = provider === 'mineru' ? '/api/v4/file-urls/batch' : '/v1/parse/jobs'
      expect(accepted).toEqual([endpoint])

      // A replacement has a new candidate ID after a restart. Its target
      // and digest still identify the uncertain submission on disk.
      const dir = await mkdtemp(join(tmpdir(), 'kb-replacement-'))
      onTestFinished(() => rm(dir, { recursive: true, force: true }))
      const replace = (documentId: string) => processDocumentFile({ ...input, config, documentId,
        artifacts: new ArtifactRepository(dir), replacementTarget: 'original' })
      await expect(replace('candidate1')).rejects.toMatchObject({ code: 'submission_unknown' })
      const reopened = new ArtifactRepository(dir)
      await reopened.deleteDocument(input.baseId, 'candidate1')
      await expect(replace('candidate2')).rejects.toMatchObject({ code: 'submission_unknown' })
      expect(accepted).toEqual([endpoint, endpoint])
      const digest = createHash('sha256').update(bytes).digest('hex')
      expect(await reopened.getJob(input.baseId, 'original', digest)).toMatchObject({ errorCode: 'submission_unknown' })
      expect(await reopened.getJob(input.baseId, 'original')).toBeUndefined()
      await reopened.deleteDocument(input.baseId, 'original')
      expect(await reopened.getJob(input.baseId, 'original', digest)).toBeUndefined()
      expect(parse).not.toHaveBeenCalled()
    } finally { post.mockRestore() }
  })

  it('persists a submission barrier before cloud POST and never retries a lost reply', async () => {
    const input = await interrupted(0)
    const config = { ...input.config, documentProcessorProvider: 'mineru', mineruApiKey: 'fixture', mineruApiHost: 'http://127.0.0.1' } as KnowledgeConfig
    let marker: string | undefined
    const post = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      marker = (await input.artifacts.getJob('base', 'document'))?.errorCode
      throw new Error('connection lost after acceptance')
    })
    try {
      await expect(processDocumentFile({ ...input, config })).rejects.toMatchObject({ code: 'submission_unknown' })
      expect(marker).toBe('submission_unknown')
      const prior = (await input.artifacts.getJob('base', 'document'))!
      await input.artifacts.saveJob({ ...prior, state: 'running' })
      await expect(processDocumentFile({ ...input, config, resume: true })).rejects.toMatchObject({ code: 'submission_unknown' })
      expect(post).toHaveBeenCalledTimes(1)
    } finally { post.mockRestore() }
  })

  it.each(['null', '[]', '{}', '{"code":0,"data":{"batch_id":"id"}}'])('does not replay an unusable cloud acknowledgement %s', async body => {
    const input = await interrupted(0)
    const config = { ...input.config, documentProcessorProvider: 'mineru', mineruApiKey: 'fixture', mineruApiHost: 'http://127.0.0.1' } as KnowledgeConfig
    const post = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(body))
    try {
      for (const resume of [false, true]) {
        await expect(processDocumentFile({ ...input, config, resume })).rejects.toMatchObject({ code: 'submission_unknown' })
      }
      expect(post).toHaveBeenCalledOnce()
      expect(parse).not.toHaveBeenCalled()
    } finally { post.mockRestore() }
  })

  it.each(['memory', 'disk'])('keeps a newer %s submission protected from old completion', async where => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-generation-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const artifacts = new ArtifactRepository(where === 'disk' ? dir : undefined)
    const key = ['base', 'path:same', 'digest'] as const
    const first = await artifacts.reserveSubmission(...key, false)
    const next = await artifacts.reserveSubmission(...key, true)
    await artifacts.settleSubmission(...key, first)
    await expect(artifacts.reserveSubmission(...key, false)).rejects.toThrow()
    await artifacts.settleSubmission(...key, next)
    await expect(artifacts.reserveSubmission(...key, false)).resolves.toEqual(expect.any(String))
  })

  it.each(['path', 'graph', 'replacement'])('settles the original %s receipt on verified recovery after a crash', async mode => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-receipt-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const input = await interrupted(0)
    const args = { ...input, sourceIdentity: mode + ':same', replacementTarget: mode === 'replacement' ? 'target' : undefined,
      config: { ...input.config, documentProcessorProvider: 'mineru' as const, mineruApiKey: 'fixture' } }
    const submit = vi.spyOn(await import('../src/knowledge/mineru.js'), 'extractPdfWithMineru').mockResolvedValue('confirmed')
    try {
      const repo = new ArtifactRepository(dir)
      const save = repo.saveJob.bind(repo)
      let stopped = false
      vi.spyOn(repo, 'saveJob').mockImplementation(async (record, key) => {
        if (!stopped) await save(record, key)
        if (record.state === 'completed') stopped = true
        if (stopped) throw new Error('stopped just after checkpoint')
      })
      await expect(processDocumentFile({ ...args, artifacts: repo })).rejects.toThrow()
      const artifacts = new ArtifactRepository(dir)
      const resumed = await processDocumentFile({ ...args, artifacts, resume: mode === 'path', reuseCompleted: mode === 'graph' })
      expect(resumed.processing.reused).toBe(true)
      expect(submit).toHaveBeenCalledOnce()
      await artifacts.deleteDocument(args.baseId, args.documentId)
      if (args.replacementTarget) await artifacts.deleteDocument(args.baseId, args.replacementTarget)
      await processDocumentFile({ ...args, artifacts, documentId: 'new' })
      expect(submit).toHaveBeenCalledTimes(2)
    } finally { submit.mockRestore() }
  })

  it('reuses a rebuilt PDF revision even when the new base has no provider receipt', async () => {
    const input = await interrupted(0)
    const config = { ...input.config, documentProcessorProvider: 'mineru' as const, mineruApiKey: 'fixture' }
    const submit = vi.spyOn(await import('../src/knowledge/mineru.js'), 'extractPdfWithMineru').mockResolvedValue('cloud result')
    try {
      const { processing } = await processDocumentFile({ ...input, config })
      const copy = await input.artifacts.copyRevision(input.baseId, input.documentId, processing, 'copy', 'new')
      const result = await processDocumentFile({ ...input, config, baseId: 'copy', documentId: 'new',
        published: copy.processing, reuseCompleted: true })
      expect(result.processing.reused).toBe(true)
      expect(submit).toHaveBeenCalledOnce()
    } finally { submit.mockRestore() }
  })

  it('reuses a completed cloud replacement after the unpublished candidate is discarded', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-replacement-result-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const input = await interrupted(0)
    const config = { ...input.config, documentProcessorProvider: 'mineru' as const, mineruApiKey: 'fixture' }
    const submit = vi.spyOn(await import('../src/knowledge/mineru.js'), 'extractPdfWithMineru').mockResolvedValue('cloud result')
    const target = 'original'
    const replace = (documentId: string, artifacts: ArtifactRepository, settings = config) =>
      processDocumentFile({ ...input, config: settings, documentId, artifacts, replacementTarget: target })
    try {
      const repo = new ArtifactRepository(dir)
      const first = await replace('candidate1', repo)
      await repo.deleteDocument(input.baseId, 'candidate1')
      const reopened = new ArtifactRepository(dir)
      const digest = first.processing.sourceHash
      expect(await reopened.getJob(input.baseId, target, digest)).toMatchObject({ state: 'completed' })
      expect(await reopened.getJob(input.baseId, target)).toBeUndefined()
      await reopened.collectDocument(input.baseId, target, [], Date.now() + 8 * 86_400_000)
      await expect(replace('changed', reopened, { ...config, mineruApiHost: 'different' }))
        .rejects.toMatchObject({ code: 'result_not_saved' })
      const next = await replace('candidate2', reopened)
      expect(next.processing.reused).toBe(true)
      expect(submit).toHaveBeenCalledOnce()
      await reopened.deleteDocument(input.baseId, target)
      expect(await reopened.getJob(input.baseId, target, digest)).toBeUndefined()
      expect((await reopened.load(input.baseId, 'candidate2', next.processing)).text).toBe('cloud result')
    } finally { submit.mockRestore() }
  })

  it.each(['upload', 'poll', 'download', 'failed', 'inflate'])('guards accepted cloud jobs through %s', async stage => {
    const input = await interrupted(0)
    const host = 'http://127.0.0.1'
    const config = { ...input.config, documentProcessorProvider: 'mineru', mineruApiKey: 'fixture', mineruApiHost: host } as KnowledgeConfig
    const gate = new ProcessingGate(new AbortController().signal, new Set())
    const args = { ...input, config, gate, sourceIdentity: 'drive:item' }
    const started = latch(), finish = latch()
    const delay = vi.spyOn(await import('../src/knowledge/processor-transport.js'), 'processingDelay').mockResolvedValue()
    const calls: string[] = []
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const path = String(url)
      calls.push(path)
      if (path.endsWith('/file-urls/batch')) return Response.json({ code: 0, data: { batch_id: 'job', file_urls: [host + '/upload'] } })
      if (path.endsWith('/download') && stage === 'inflate') {
        const zip = new JSZip().file('result.md', 'parsed text')
        return new Response(await zip.generateAsync({ type: 'arraybuffer' }))
      }
      if (path.endsWith('/upload') && stage !== 'upload') return new Response(null)
      if (path.endsWith('/batch/job') && stage !== 'poll') {
        return Response.json({ code: 0, data: { extract_result: [{ state: stage === 'failed' ? 'failed' : 'done', full_zip_url: host + '/download' }] } })
      }
      return new Response(null, { status: 400 })
    })
    try {
      if (stage === 'inflate') {
        inflate.mockImplementationOnce(async () => {
          started.resolve()
          await finish.promise
          return 'parsed text'
        })
        const task = processDocumentFile(args)
        try {
          await started.promise
          gate.pause()
          let drained = false
          const pause = gate.drainParsers().then(() => { drained = true })
          await new Promise(resolve => setImmediate(resolve))
          expect(drained).toBe(false)
          finish.resolve()
          await pause
          gate.resume()
          expect((await task).text).toBe('parsed text')
          expect(inflate).toHaveBeenCalledOnce()
          expect(calls.filter(url => url.endsWith('/download'))).toHaveLength(1)
        } finally {
          finish.resolve()
          gate.resume()
          await task.catch(() => {})
        }
      } else if (stage === 'failed') {
        expect((await processDocumentFile(args)).text).toBe('complete local text')
        expect(parse).toHaveBeenCalledOnce()
      } else {
        await expect(processDocumentFile(args)).rejects.toMatchObject({ code: 'submission_unknown' })
        await expect(processDocumentFile({ ...args, documentId: 'later' })).rejects.toMatchObject({ code: 'submission_unknown' })
        expect(parse).not.toHaveBeenCalled()
        expect(calls.at(-1)).toContain(stage === 'poll' ? '/batch/job' : '/' + stage)
      }
      expect(calls.filter(url => url.endsWith('/file-urls/batch'))).toHaveLength(1)
    } finally { request.mockRestore(); delay.mockRestore() }
  })

  it.each(['partial', 'unavailable', 'extraction'])('saves one redacted caption warning for %s failures', async mode => {
    const input = await interrupted(0)
    const config = { ...input.config, imageCaptionProvider: 'openai' as const, imageCaptionModel: 'test',
      imageCaptionBaseUrl: 'http://127.0.0.1/v1?tenant=example', imageCaptionApiKey: '' }
    const extract = vi.spyOn(await import('../src/knowledge/ocr.js'), 'extractPdfImages')
    if (mode === 'extraction') extract.mockRejectedValue(new Error('private details'))
    else extract.mockResolvedValue([1, 2].map(page => ({ width: 160, height: 160, data: new Uint8ClampedArray(160 * 160 * 4), page })))
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('private details', { status: 400 }))
    if (mode === 'partial') request.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'Useful diagram' } }] }))
    try {
      const result = await processDocumentFile({ ...input, config })
      const saved = await input.artifacts.load(input.baseId, input.documentId, result.processing)
      expect(saved.text).toContain('complete local text')
      expect(saved.text.includes('Useful diagram')).toBe(mode === 'partial')
      if (mode === 'partial') {
        const caption = saved.blocks.at(-1)!
        expect(caption).toMatchObject({ type: 'caption', pageIndex: 0 })
        expect(saved.text.slice(caption.textStart, caption.textEnd)).toBe(caption.text)
        const chunks = chunkParsedDocument(saved, result.processing.revision, 512, 0)
        expect(chunks.at(-1)?.sourceSpans).toMatchObject([{ blockType: 'caption', pageIndex: 0 }])
      }
      expect(saved.warnings.filter(warning => warning.code === 'caption_failed')).toHaveLength(1)
      expect(JSON.stringify(saved.warnings)).not.toContain('private details')
      if (mode !== 'extraction') expect(String(request.mock.calls[0]?.[0])).toBe('http://127.0.0.1/v1/chat/completions?tenant=example')
    } finally { extract.mockRestore(); request.mockRestore() }
  })

  it('tracks the effective caption endpoint across fallback and explicit routing', () => {
    const route = { ...config, imageCaptionProvider: 'openai' as const, imageCaptionBaseUrl: '', embeddingBaseUrl: 'https://example.test/v1/' }
    expect(processorFingerprint(route)).toBe(processorFingerprint({ ...route, imageCaptionBaseUrl: 'https://example.test/v1' }))
    expect(processorFingerprint(route)).not.toBe(processorFingerprint({ ...route, embeddingBaseUrl: 'https://another.test/v1' }))
    const at = (base: string) => processorFingerprint({ ...route, embeddingBaseUrl: base })
    expect(at('https://example.test/v1/?tenant=a')).toBe(at('https://example.test/v1?tenant=a'))
    expect(at('https://example.test/v1?tenant=a/')).not.toBe(at('https://example.test/v1?tenant=a'))
  })

  it('stops after three interrupted startup attempts without starting the parser', async () => {
    const input = await interrupted(3)
    await expect(processDocumentFile({ ...input, resume: true })).rejects.toMatchObject({ code: 'recovery_limit_reached' })
    expect(parse).not.toHaveBeenCalled()
    expect(await input.artifacts.getJob('base', 'document')).toMatchObject({ state: 'failed', startupAttempts: 3, errorCode: 'recovery_limit_reached' })
    await expect(processDocumentFile({ ...input, resume: true })).rejects.toMatchObject({ code: 'recovery_limit_reached' })
    expect(parse).not.toHaveBeenCalled()
  })

  it('polls an accepted local job after caption edits and keeps lost jobs on hold across document IDs', async () => {
    const input = await interrupted(0)
    const config = { ...input.config, documentProcessorProvider: 'mineru-local' as const, mineruLocalUrl: 'http://127.0.0.1' }
    const args = { ...input, config, sourceIdentity: 'test-source' }
    const shutdown = new AbortController()
    const remote = vi.spyOn(await import('../src/knowledge/mineru-local.js'), 'extractWithMineruLocal')
      .mockImplementationOnce(async (_bytes, _name, _settings, options) => {
        await options?.beforeSubmit?.()
        options?.onProgress?.({ stage: 'queued', jobId: 'pending' })
        shutdown.abort()
        throw new DOMException('stopped', 'AbortError')
      })
      .mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'job_lost' }))
      .mockImplementationOnce(async (_bytes, _name, _settings, options) => {
        await options?.beforeSubmit?.()
        throw new Error('unexpected new submission')
      })
    try {
      await expect(processDocumentFile({ ...args, signal: shutdown.signal, shutdown: shutdown.signal })).rejects.toThrow()
      await expect(processDocumentFile({ ...args, config: { ...config, mineruLocalUrl: 'http://localhost:9000' } }))
        .rejects.toMatchObject({ code: 'result_not_saved' })
      expect(remote).toHaveBeenCalledOnce()
      await expect(processDocumentFile({ ...args, config: { ...config, imageCaptionModel: 'new' } }))
        .rejects.toMatchObject({ code: 'job_lost' })
      expect(remote.mock.calls[1]![3]?.resumeJobId).toBe('pending')
      await expect(processDocumentFile(args)).rejects.toMatchObject({ code: 'job_lost' })
      expect(remote).toHaveBeenCalledTimes(2)
      await expect(processDocumentFile({ ...args, documentId: 'new' })).rejects.toMatchObject({ code: 'submission_unknown' })
    } finally { remote.mockRestore() }
  })

  it('preserves a running remote job ID if recovery stops immediately after its first checkpoint', async () => {
    const input = await interrupted(0)
    const config = { ...input.config, documentProcessorProvider: 'mineru-local' } as KnowledgeConfig
    const prior = (await input.artifacts.getJob('base', 'document'))!
    await input.artifacts.saveJob({ ...prior, fingerprint: processorFingerprint(config), progress: { stage: 'parsing', jobId: 'known-local-job' } })
    const save = input.artifacts.saveJob.bind(input.artifacts)
    vi.spyOn(input.artifacts, 'saveJob').mockImplementation(async row => {
      await save(row)
      throw new Error('stopped after durable checkpoint')
    })
    for (const startupAttempts of [1, 2, 3]) {
      await expect(processDocumentFile({ ...input, config, resume: true })).rejects.toThrow('stopped after durable checkpoint')
      expect(await input.artifacts.getJob('base', 'document')).toMatchObject({
        state: 'running', startupAttempts, progress: { stage: 'checking', jobId: 'known-local-job' },
      })
    }
    vi.mocked(input.artifacts.saveJob).mockRestore()
    await expect(processDocumentFile({ ...input, config, resume: true })).rejects.toMatchObject({ code: 'recovery_limit_reached' })
    const remote = vi.spyOn(await import('../src/knowledge/mineru-local.js'), 'extractWithMineruLocal')
      .mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'network_error' }))
    try {
      await expect(processDocumentFile({ ...input, config })).rejects.toMatchObject({ code: 'poll_interrupted' })
      expect(remote.mock.calls[0]![3]?.resumeJobId).toBe('known-local-job')
    } finally { remote.mockRestore() }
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
