/**
 * Issue #73: the startup artifact scan used to run on the service-init path and
 * await two filesystem calls per document, so a 7k-document library could
 * exceed the host's 60s startup budget. The scan is best-effort GC and must not
 * gate readiness.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { FakeTable } from './helpers/memory-kv-table.js'
import { Context } from '@deepseek-ai/cordis'
import { chmod, mkdtemp, rm, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DirectoryImportResumeStore } from '../src/knowledge/import-resume.js'
import { randomUUID } from 'node:crypto'
import { ArtifactRepository } from '../src/knowledge/artifacts.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import type { Config } from '../src/knowledge/config.js'
import { parsedTextDocument } from '../src/knowledge/parsed-document.js'
import type { Store } from '../src/knowledge/store.js'

function fakeDomain(): Domain<typeof knowledgeDomainSpec> {
  const tables = { bases: new FakeTable<string, unknown>(), documents: new FakeTable<string, unknown>() }
  let globalValue: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  return {
    name: 'knowledge',
    global: { get: () => globalValue, set: async (value: unknown) => { globalValue = value } },
    table: (name: string) => tables[name as keyof typeof tables] as unknown,
    close: async () => {},
  } as unknown as Domain<typeof knowledgeDomainSpec>
}

const TEST_CONFIG: Config = {
  embeddingProvider: 'none', embeddingBaseUrl: '', embeddingModel: '', embeddingApiKey: '',
  rerankModel: '', rerankBaseUrl: '', rerankApiKey: '', localRerankTimeoutMs: 60000,
  smartChunk: true, chunkSeparator: '\n\n', chunkSize: 800, chunkOverlap: 100,
  topK: 6, searchMode: 'auto', similarityThreshold: 0, mmrDiversity: 0,
  rrfVectorWeight: 1, embeddingBatchSize: 32, siblingChunks: 1,
  localModelCacheDir: '', hfEndpoint: '', chunkStorePath: '',
  documentProcessorProvider: 'builtin', mineruApiKey: '', mineruApiHost: '',
  semanticChunk: false, semanticChunkThreshold: 0.75, chunkTokenLimit: 0,
  conflictStrategy: 'rename', urlRefreshHours: 0,
  imageCaptionProvider: 'off', imageCaptionModel: '', imageCaptionBaseUrl: '', imageCaptionApiKey: '',
  resumeInterruptedOnStartup: true, autoRetrieve: true, autoRetrieveWeight: 3,
  localWorkerIdleTimeoutMs: 60000,
}

const dirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {})
})

async function mountShared(domain: Domain<typeof knowledgeDomainSpec>, dir: string): Promise<{ service: KnowledgeService; dispose(): Promise<void> }> {
  const ctx = new Context()
  ctx.provide('webServer', { routes: [], register: () => () => {} })
  ctx.provide('storageDomain', { open: async () => domain })
  const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite') })
  return { service: ctx.get('knowledge') as KnowledgeService, dispose: () => fiber.dispose() }
}

describe('startup artifact cleanup (issue #73)', () => {
  async function seededDomain(count: number) {
    const domain = fakeDomain()
    await domain.table('bases').put('base', { id: 'base', name: 'base', description: '', createdAt: 1, updatedAt: 1 })
    for (let i = 0; i < count; i++) {
      await domain.table('documents').put(`doc${i}`, {
        id: `doc${i}`, baseId: 'base', title: 'document', sourceType: 'text', rawText: '',
        charCount: 0, chunkCount: 0, incomplete: false, createdAt: 1, updatedAt: 1,
      })
    }
    return domain
  }

  it.skipIf(process.platform === 'win32')('keeps new local data private under a traversable parent without changing that parent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-private-data-')); dirs.push(dir)
    await chmod(dir, 0o755)
    vi.stubEnv('DSH_HOME', dir)
    const app = await mountShared(await seededDomain(1), dir)
    try {
      await app.service.whenReady()
      const store = (app.service as unknown as { store: Store }).store
      const raw = await store.raw!.write('base', 'doc0', '.txt', Buffer.from('confidential'))
      const copied = await store.raw!.writeRel('base', 'nested/original.txt', Buffer.from('confidential'))
      const repository = new ArtifactRepository(join(dir, 'knowledge-artifacts'))
      const saved = await repository.save('base', 'doc0', parsedTextDocument('confidential', new Uint8Array([1]), 'builtin', 'options'))
      const paths = ['chunks.sqlite', 'chunks.sqlite-wal', 'chunks.sqlite-shm', 'knowledge-store-owner.json',
        'knowledge-raw', join('knowledge-raw', raw), join('knowledge-raw', copied), 'knowledge-artifacts',
        join('knowledge-artifacts', saved.artifactId), join('knowledge-artifacts', saved.artifactId, 'document.json'),
        join('knowledge-artifacts', saved.artifactId, 'manifest.json')]
      for (const name of paths) expect((await stat(join(dir, name))).mode & 0o077, name).toBe(0)
      expect((await stat(dir)).mode & 0o777).toBe(0o755)
    } finally { await app.dispose() }
  })

  it('preserves the default and a real resume record when SQLite and domain inventory disagree', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-metadata-guard-')); dirs.push(dir)
    vi.stubEnv('DSH_HOME', dir)
    const domain = await seededDomain(1), first = await mountShared(domain, dir)
    await first.service.whenReady()
    await first.dispose()
    const records = new DirectoryImportResumeStore({ home: dir, chunkStorePath: join(dir, 'chunks.sqlite') }, () => {})
    const jobId = randomUUID()
    await records.remember({ jobId, kind: 'flat', baseId: 'base', path: dir })
    await domain.table('bases').delete('base')
    const saved = domain.global.get()
    const attempt = await mountShared(domain, dir)
    try {
      await attempt.service.whenReady()
      expect((attempt.service as unknown as { storageError: Error }).storageError.message).toMatch(/metadata is empty/)
      expect(domain.global.get()).toEqual(saved)
      expect((await records.list()).map(job => job.jobId)).toContain(jobId)
    } finally { await attempt.dispose() }
  })

  it.each([0, 1])('protects old artifact directories when a base has %s document rows and many unknown trees', async count => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-artifact-inventory-')); dirs.push(dir)
    const domain = await seededDomain(count), first = await mountShared(domain, dir)
    await first.dispose()
    const artifactRoot = join(dir, 'knowledge-artifacts'), repository = new ArtifactRepository(artifactRoot)
    const output = parsedTextDocument('preserved evidence', new Uint8Array([1]), 'builtin', 'options')
    const old = new Date(Date.now() - 9 * 86400_000)
    const ids = Array.from({ length: count ? 6 : 1 }, (_, i) => 'unmatched-' + i)
    for (const id of ids) {
      await repository.save('base', id, output)
      await utimes(join(artifactRoot, 'base', id), old, old)
    }
    const next = await mountShared(domain, dir)
    try {
      await (next.service as unknown as {collectStaleArtifacts(): Promise<void>}).collectStaleArtifacts()
      for (const id of ids) expect((await stat(join(artifactRoot, 'base', id))).isDirectory()).toBe(true)
    } finally { await next.dispose() }
  })

  it('keeps a 7,200-document library ready with bounded work and cancels collection on teardown', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-startup-gc-cancel-'))
    dirs.push(dir)
    vi.stubEnv('DSH_HOME', dir)
    const domain = await seededDomain(7200)
    let release!: (value: number) => void
    const pending = new Promise<number>(resolve => { release = resolve })
    const collect = vi.spyOn(ArtifactRepository.prototype, 'collectDocument').mockImplementation(() => pending)
    const mounted = await mountShared(domain, dir)
    try {
      await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(4))
      const signal = collect.mock.calls[0][4]
      expect(signal?.aborted).toBe(false)
      await mounted.dispose()
      expect(signal?.aborted).toBe(true)
      release(0)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(collect).toHaveBeenCalledTimes(4)
    } finally {
      release(0)
      await mounted.dispose()
    }
  })

  it('pins the latest live revision when a rebuild finishes during the queued scan', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-startup-gc-current-'))
    dirs.push(dir)
    vi.stubEnv('DSH_HOME', dir)
    const domain = await seededDomain(1)
    let pins: Parameters<ArtifactRepository['collectDocument']>[2] | undefined
    vi.spyOn(ArtifactRepository.prototype, 'collectDocument').mockImplementation(async (_base, _doc, value) => { pins = value; return 0 })
    const mounted = await mountShared(domain, dir)
    try {
      await vi.waitFor(() => expect(pins).toBeDefined())
      const store = (mounted.service as unknown as { store: Store }).store
      const doc = store.getDocument('doc0')!
      await store.putDocument({ ...doc, processing: {
        revision: 'rebuilt', artifactId: 'base/doc0/rebuilt', sourceHash: 'hash',
        provider: 'builtin', optionsFingerprint: 'options', parsedAt: 1, completeness: 'complete', warnings: [],
      } })
      expect(typeof pins === 'function' ? pins() : pins).toContain('rebuilt')
    } finally { await mounted.dispose() }
  })

  it('keeps live and job revisions, drops only stale unpinned artifacts and honors cancellation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-startup-gc-files-'))
    dirs.push(dir)
    const repository = new ArtifactRepository(dir)
    const output = parsedTextDocument('evidence', new Uint8Array([1]), 'builtin', 'options')
    const [live, job, stale, recent] = await Promise.all(Array.from({ length: 4 }, () => repository.save('base', 'doc', output)))
    const old = new Date(Date.now() - 8 * 24 * 3600_000)
    for (const info of [live, job, stale]) await utimes(join(dir, info.artifactId), old, old)
    await repository.saveJob({ version: 1, baseId: 'base', documentId: 'doc', sourceHash: 'hash',
      fingerprint: 'options', state: 'running', progress: { stage: 'parsing' }, updatedAt: 1, artifact: job })
    const abandoned = await repository.save('base', 'gone', output)
    await utimes(join(dir, 'base', 'gone'), old, old)
    await repository.collectOrphans('base', id => id === 'gone', new AbortController().signal)
    await expect(stat(join(dir, abandoned.artifactId))).rejects.toMatchObject({ code: 'ENOENT' })
    const canceled = new AbortController()
    canceled.abort()
    expect(await repository.collectDocument('base', 'doc', [], Date.now(), canceled.signal)).toBe(0)
    expect(await repository.collectDocument('base', 'doc', () => undefined)).toBe(0)
    expect(await repository.collectDocument('base', 'doc', () => [live.revision])).toBe(1)
    for (const info of [live, job, recent]) expect((await stat(join(dir, info.artifactId))).isDirectory()).toBe(true)
    await expect(stat(join(dir, stale.artifactId))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reports removals from every overlapping cleanup worker', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-gc-count-')); dirs.push(dir)
    vi.stubEnv('DSH_HOME', dir)
    const domain = await seededDomain(2)
    let release!: () => void
    const both = new Promise<void>(resolve => { release = resolve })
    let active = 0
    vi.spyOn(ArtifactRepository.prototype, 'collectDocument').mockImplementation(async () => {
      if (++active === 2) release()
      await both
      return 2
    })
    const app = await mountShared(domain, dir)
    const logger = (app.service as unknown as { ctx: Context }).ctx.logger
    const report = vi.spyOn(logger, 'info')
    try {
      await vi.waitFor(() => expect(report).toHaveBeenCalledWith(expect.stringContaining('removed 4 stale revision(s)')))
    } finally { release(); await app.dispose() }
  })

  it('finishes service init before the detached artifact scan completes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-startup-gc-'))
    dirs.push(dir)
    vi.stubEnv('DSH_HOME', dir)
    const domain = fakeDomain()

    const first = await mountShared(domain, dir)
    try {
      const base = await first.service.createBase({ name: 'gc' })
      await first.service.addTextDocument({ baseId: base.id, title: 'doc', content: '启动扫描期间不应阻塞就绪的文档内容。' })
      await first.service.waitForIdle()
    } finally {
      await first.dispose()
    }

    // The scan would hang forever at the first document. Service init must not
    // wait for it: the timeout below catches the old serial-await behavior.
    let release!: (value: number) => void
    const pending = new Promise<number>(resolve => { release = resolve })
    const collect = vi.spyOn(ArtifactRepository.prototype, 'collectDocument').mockImplementation(() => pending)

    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('knowledge init waited for artifact cleanup')), 5000)
    })
    const started = Date.now()
    let second: { service: KnowledgeService; dispose(): Promise<void> } | undefined
    try {
      second = await Promise.race([mountShared(domain, dir), timeout])
      expect(Date.now() - started).toBeLessThan(3000)
      await vi.waitFor(() => expect(collect).toHaveBeenCalled(), { timeout: 2000 })
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      release(0)
      await second?.dispose()
    }
  }, 20_000)
})
