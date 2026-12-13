/**
 * Quota estimates must use the same per-chunk storage term as `usageOverview`.
 * The old `files-batch`/path estimate charged only twice the raw bytes, so a
 * text-heavy import passed the pre-check and then consumed 3-4x its estimate.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Store } from '../src/knowledge/store.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import type { Config } from '../src/knowledge/config.js'
import {
  CHUNK_STORAGE_BYTES,
  DOCUMENT_ROW_BYTES,
  estimateFileChunkCount,
  estimateFileStorageBytes,
  estimatePathImportBytes,
  storedDocumentBytes,
} from '../src/knowledge/storage-estimate.js'
import { fakeDomain } from './helpers/memory-kv-table.js'
import { makeCompressedDocx, makeCompressedPdf } from './helpers/compressed-docs.js'

/** Build a minimal, structurally valid single-page PDF with one text line. */
function makePdf(text: string): Buffer {
  const objects: string[] = []
  const add = (body: string): number => {
    objects.push(body)
    return objects.length
  }
  add('<< /Type /Catalog /Pages 2 0 R >>')
  add('<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`
  add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>')
  add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n')]
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(Buffer.concat(chunks).length)
    chunks.push(Buffer.from(`${index + 1} 0 obj\n${body}\nendobj\n`))
  })
  const xrefPos = Buffer.concat(chunks).length
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) xref += `${String(offset).padStart(10, '0')} 00000 n \n`
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`))
  return Buffer.concat(chunks)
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
const fibers: Array<{ dispose(): Promise<void> }> = []

afterEach(async () => {
  for (const fiber of fibers.splice(0)) await fiber.dispose().catch(() => undefined)
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => undefined)
})

async function mount(): Promise<KnowledgeService> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-storage-estimate-'))
  dirs.push(dir)
  const ctx = new Context()
  ctx.provide('webServer', { host: '127.0.0.1', register: () => () => {} })
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite') })
  fibers.push(fiber as unknown as { dispose(): Promise<void> })
  const service = ctx.get('knowledge') as KnowledgeService
  await service.whenReady()
  return service
}

describe('storage estimate', () => {
  it('uses exactly the usageOverview per-document formula', () => {
    expect(storedDocumentBytes(4000, 3900, 5))
      .toBe(4000 + 3900 + 5 * CHUNK_STORAGE_BYTES + DOCUMENT_ROW_BYTES)
    // Without a raw file the source text stands in for the raw byte count.
    expect(storedDocumentBytes(undefined, 3900, 0)).toBe(3900 + 3900 + DOCUMENT_ROW_BYTES)
  })

  it('converts the token budget to characters before estimating chunks', () => {
    // `chunkSize` is a token budget: 800 tokens × 3.5 chars/token = 2,800
    // characters per chunk, so 4,000 bytes need two chunks, not five.
    expect(estimateFileChunkCount(4000, 800)).toBe(2)
    // Round a half-character upward before taking the per-file ceiling.
    expect(estimateFileChunkCount(1796, 513)).toBe(1)
    expect(estimateFileChunkCount(1797, 513)).toBe(2)
    expect(estimateFileStorageBytes(4000, 800))
      .toBe(8000 + 2 * CHUNK_STORAGE_BYTES + 512)
    // Ten 1,000-byte files: the per-file chunk floor is not added on top of
    // the aggregate count (that double-counted every document).
    expect(estimatePathImportBytes(10, 10_000, 1000))
      .toBe(20_000 + 10 * 512 + 10 * CHUNK_STORAGE_BYTES)
    // Empty content stores no chunks but keeps the per-file row overhead.
    expect(estimateFileStorageBytes(0, 800)).toBe(512)
  })

  it.each([512, 5_000_000])('releases the seeded bytes when an older rebuild left a stale marker of %i', async oldCharge => {
    const service = await mount()
    const base = await service.createBase({ name: 'previous release', config: { ownerId: 'alice' } })
    const kept = await service.addTextDocument({ baseId: base.id, title: 'kept', content: 'still present' })
    const changed = await service.addTextDocument({ baseId: base.id, title: 'changed', content: 'expanded text '.repeat(500) })
    await service.waitForIdle()
    const store = (service as unknown as { requireStore(): Store }).requireStore()
    const before = store.getDocument(changed.id)!
    await store.putDocument({ ...before, quotaUserId: 'alice', quotaChargedBytes: oldCharge })
    const remaining = store.getDocument(kept.id)!
    await service.deleteDocument(changed.id)
    expect((await service.beginStorageQuota('alice'))?.usedBytes).toBe(storedDocumentBytes(undefined, remaining.charCount, remaining.chunkCount))
  })

  it('separates anonymous service searches from managed accounts', async () => {
    const service = await mount()
    const base = await service.createBase({ name: 'search' })
    await service.addTextDocument({ baseId: base.id, title: 'notice', content: 'shared records' })
    await service.search({ query: 'records', baseIds: [base.id] })
    const usage = await service.usageOverview()
    expect(usage.users.find(row => row.userId === 'service')?.searches).toBe(1)
    expect(usage.totals).toMatchObject({ users: 0, searches: 1 })
    expect((await service.adminUsers()).some(row => row.userId === 'service')).toBe(false)
    expect(() => service.setUserControls('service', { storageLimitBytes: 100 })).toThrow(/read-only/)
  })

  it('keeps the owner/public fallback for documents without importedBy', async () => {
    const service = await mount()
    const base = await service.createBase({ name: 'owned', config: { ownerId: 'alice' } })
    await service.addTextDocument({ baseId: base.id, title: 'legacy.md', content: 'owner attribution text' })
    await service.waitForIdle()
    const usage = await service.usageOverview()
    // No importedBy: the per-document estimate still lands on the base owner.
    const owner = usage.users.find(user => user.userId === 'alice')
    expect(owner?.storageBytes ?? 0).toBeGreaterThan(0)
    expect(owner?.documents).toBe(1)
    expect(usage.users.find(user => user.userId === 'public')?.storageBytes ?? 0).toBe(0)
  }, 30_000)

  it('stays within 0.5x-1.7x of usageOverview for 8 KiB of text and a 1 MiB binary', async () => {
    const service = await mount()
    const chunkSize = service.getConfigFor('unused').chunkSize

    // 8 KiB text: usageOverview charges source + extracted text + chunks + row.
    const textBase = await service.createBase({ name: 'estimate-text' })
    const textContent = 'quota estimate text '.repeat(400) // 8,000 chars, ASCII bytes == chars
    await service.addTextDocument({ baseId: textBase.id, title: 'estimate.md', content: textContent })
    await service.waitForIdle()
    const textReported = (await service.usageOverview()).users.find(user => user.userId === 'public')?.storageBytes ?? 0
    const textEstimate = estimateFileStorageBytes(Buffer.byteLength(textContent, 'utf8'), chunkSize)
    expect(textEstimate).toBeGreaterThanOrEqual(textReported * 0.5)
    expect(textEstimate).toBeLessThanOrEqual(textReported * 1.7)

    // A real binary (single-page PDF ≈1 MiB) goes through the normal parse and
    // chunk path; its extracted text is of the same order as its byte size. The
    // estimate must stay in the same band, not merely be conservative.
    const binaryBase = await service.createBase({ name: 'estimate-binary' })
    const binaryText = 'binary quota text '.repeat(58_255) // ≈1.05 M chars
    const binary = makePdf(binaryText)
    await service.addFileDocument({ baseId: binaryBase.id, fileName: 'large.pdf', contentBase64: binary.toString('base64') })
    await service.waitForIdle()
    const binaryReported = ((await service.usageOverview()).users.find(user => user.userId === 'public')?.storageBytes ?? 0) - textReported
    expect(binaryReported).toBeGreaterThan(1024 * 1024)
    const binaryEstimate = estimateFileStorageBytes(binary.length, chunkSize)
    expect(binaryEstimate).toBeGreaterThanOrEqual(binaryReported * 0.5)
    expect(binaryEstimate).toBeLessThanOrEqual(binaryReported * 1.7)
  }, 120_000)

  it('charges a 512-byte row for each new directory container', () => {
    // Ten files at a 1,000-token budget (3,500 chars/chunk) need ten chunks;
    // three new directories add three document rows and no chunks.
    expect(estimatePathImportBytes(10, 10_000, 1000, { directories: 3 }))
      .toBe(20_000 + 13 * 512 + 10 * CHUNK_STORAGE_BYTES)
  })

  it('uses per-file chunk ceilings instead of one aggregate rounding', () => {
    // 3 x 4,000 bytes at a 3,500-character budget: each file needs two chunks
    // (six total). ceil(12,000 / 3,500) = 4 and the file-count floor is 3, so
    // the aggregate form undercounts by two chunks.
    const fileBytes = [4_000, 4_000, 4_000]
    expect(estimatePathImportBytes(3, 12_000, 1000, { fileBytes }))
      .toBe(24_000 + 3 * 512 + 6 * CHUNK_STORAGE_BYTES)
    expect(estimatePathImportBytes(3, 12_000, 1000))
      .toBe(24_000 + 3 * 512 + 4 * CHUNK_STORAGE_BYTES)
  })

  it.each(['flat', 'tree'] as const)('counts and imports suffix-only names during %s scans', async kind => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-suffix-'))
    dirs.push(dir)
    await writeFile(join(dir, '.MD'), 'article')
    await writeFile(join(dir, '.unsupported'), 'skipped')
    const base = await service.createBase({ name: 'names' })
    expect(await service.estimatePathImport(dir, base.id, undefined, kind)).toMatchObject({ files: 1, bytes: 7 })
    if (kind === 'tree') await service.importDirectoryTree(base.id, dir)
    else await service.importDirectory({ baseId: base.id, path: dir })
    await service.waitForIdle()
    expect(service.listDocuments(base.id).filter(d => d.sourceType === 'file').map(d => d.fileName)).toEqual(['.MD'])
  })

  it('counts only new files/directories in a path pre-scan', async () => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-path-estimate-'))
    dirs.push(dir)
    await writeFile(join(dir, 'a.md'), '# a\n\nunchanged body')
    const base = await service.createBase({ name: 'path-estimate' })
    await service.importFromPath(base.id, dir)
    const stable = await service.estimatePathImport(dir, base.id)
    // Every supported file and the root container are already bound.
    expect(stable).toMatchObject({ kind: 'directory', files: 0, directories: 0, bytes: 0 })
    expect(stable.fileBytes).toEqual([])

    await mkdir(join(dir, 'new'))
    const added = 'new file body '.repeat(30)
    await writeFile(join(dir, 'new', 'b.md'), added)
    const changed = await service.estimatePathImport(dir, base.id)
    expect(changed.files).toBe(1)
    expect(changed.directories).toBe(1)
    expect(changed.bytes).toBe(Buffer.byteLength(added))
    expect(changed.fileBytes).toEqual([Buffer.byteLength(added)])
  }, 30_000)

  it('matches the flat file selection and the separate tree change budget', async () => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-estimate-file-limit-'))
    dirs.push(dir)
    await writeFile(join(dir, 'a.md'), 'stable body')
    const base = await service.createBase({ name: 'bounded estimate' })
    await service.importFromPath(base.id, dir)
    await writeFile(join(dir, 'z.md'), 'additional body')
    Object.assign(service, { directoryMaxFiles: 1 })
    const internal = service as unknown as { sourceEntries(baseId: string, path: string): Promise<import('node:fs').Dirent[]> }
    const list = internal.sourceEntries.bind(internal)
    const order = vi.spyOn(internal, 'sourceEntries').mockImplementation(async (id, path) =>
      (await list(id, path)).sort((a, b) => a.name.localeCompare(b.name)))
    try {
      expect(await service.estimatePathImport(dir, base.id, undefined, 'flat')).toMatchObject({ files: 0, directories: 0, bytes: 0 })
      expect(await service.estimatePathImport(dir, base.id)).toMatchObject({ files: 1, directories: 0, bytes: 15 })
      const aborted = new AbortController()
      order.mockImplementationOnce(async () => { aborted.abort(); return [] })
      await expect(service.estimatePathImport(dir, base.id, undefined, 'flat', aborted.signal)).rejects.toMatchObject({ name: 'AbortError' })
    } finally { order.mockRestore() }
  })

  it('credits the original payer for a failed index on both file and directory retry', async () => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-estimate-repair-'))
    dirs.push(dir)
    const path = join(dir, 'memo.md')
    await writeFile(path, 'first text')
    const base = await service.createBase({ name: 'repair' })
    await service.importFileFromPath(base.id, path, 'dave')
    const { store } = service as unknown as { store: import('../src/knowledge/store.js').Store }
    const doc = store.findDocumentBySourcePath(base.id, path)!
    await store.putDocument({ ...doc, embeddingError: 'failed', errorCode: 'embedding_provider' })
    for (const target of [path, dir]) {
      const estimate = await service.estimatePathImport(target, base.id, 'dave')
      expect(estimate.files).toBe(1)
      expect(estimate.replacementCredit).toBe(estimateFileStorageBytes(10, service.getConfigFor(base.id).chunkSize))
      expect((await service.estimatePathImport(target, base.id, 'other')).files).toBe(0)
    }
  })

  it('estimates the change in owned source storage without crediting another account', async () => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-estimate-replace-'))
    dirs.push(dir)
    const path = join(dir, 'memo.md')
    await writeFile(path, 'first text')
    const base = await service.createBase({ name: 'replace' })
    await service.importFileFromPath(base.id, path, 'dave')
    await writeFile(path, 'newer text ')
    const estimate = await service.estimatePathImport(path, base.id, 'dave')
    expect(estimate.files).toBe(1)
    expect(estimate.replacementCredit).toBeGreaterThanOrEqual(estimateFileStorageBytes(10, service.getConfigFor(base.id).chunkSize))
    expect(await service.estimatePathImport(path, base.id, 'other')).toMatchObject({ files: 0, bytes: 0, replacementCredit: 0 })
  })

  it('counts only the initiating operator’s new files during a cross-account rescan', async () => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-estimate-owner-'))
    dirs.push(dir)
    const base = await service.createBase({ name: 'Two operators' })
    const path = join(dir, 'original.md')
    await writeFile(path, 'Longer original')
    await service.importDirectoryTree(base.id, dir, undefined, 'dave')
    await writeFile(path, 'smaller')
    expect(await service.estimatePathImport(dir, base.id, 'other')).toMatchObject({ files: 0, directories: 0, bytes: 0 })
    await writeFile(join(dir, 'new.md'), 'extra')
    for (const mode of ['tree', 'flat'] as const) {
      expect(await service.estimatePathImport(dir, base.id, 'other', mode)).toMatchObject({ files: 1, directories: 0, bytes: 5, fileBytes: [5] })
    }
  })

  it('repairs an index from an older publication when the restored raw copy already matches the source', async () => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-restore-digest-'))
    dirs.push(dir)
    const base = await service.createBase({ name: 'Mixed restore' })
    const path = join(dir, 'policy.md')
    await writeFile(path, 'old policy')
    await service.importFileFromPath(base.id, path)
    const store = (service as unknown as { store: Store }).store
    const doc = store.getDocument(service.listDocuments(base.id)[0]!.id)!
    const fresh = Buffer.from('new policy')
    await writeFile(path, fresh)
    await store.raw!.writeRel(base.id, doc.rawFilePath!.slice(base.id.length + 1), fresh)
    expect((await service.importFileFromPath(base.id, path)).imported).toBe(true)
    expect(store.getDocument(doc.id)?.rawText).toBe('new policy')
    expect(store.listChunks(base.id)[0]?.text).toContain('new policy')
    expect((await service.importFileFromPath(base.id, path)).imported).toBe(false)
  })

  it('reconciles an administrator rechunk with the charged owner and credits deletion even when sidecar cleanup fails', async () => {
    const service = await mount()
    const base = await service.createBase({ name: 'manual-reindex', config: { chunkSize: 1024 } })
    const quota = (await service.beginStorageQuota('dave'))!
    const { id } = await service.addTextDocument({ baseId: base.id, title: 'Document',
      content: Array.from({ length: 1100 }, (_, i) => 'Unique sentence number ' + i + '.').join(' ') }, quota)
    const previous = quota.usedBytes
    service.setUserControls('dave', { storageLimitBytes: previous })
    await service.renameBase(base.id, { config: { chunkSize: 120, chunkOverlap: 0 } })
    const current = await service.reindexDocument(id, { mode: 'rechunk' })
    expect(current.quotaChargedBytes).toBeGreaterThan(previous)
    expect(quota.usedBytes).toBe(current.quotaChargedBytes)
    const artifacts = (service as unknown as { artifacts: { deleteDocument(baseId: string, id: string): Promise<void> } }).artifacts
    vi.spyOn(artifacts, 'deleteDocument').mockRejectedValueOnce(new Error('sidecar temporarily unavailable'))
    await service.deleteDocument(id)
    expect(quota.usedBytes).toBe(0)
    expect(service.listDocuments(base.id)).toHaveLength(0)
  })

  it('bounds the path pre-scan with the same depth cap as the importer', async () => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-path-depth-cap-'))
    dirs.push(dir)
    // Root plus ten nested levels = eleven directories on disk. scanDirectory
    // stops recursing past DIRECTORY_MAX_DEPTH (8), so the estimate counts the
    // root and levels 1-8 (nine reachable containers) only.
    let nested = dir
    for (let level = 1; level <= 10; level += 1) {
      nested = join(nested, `level-${level}`)
    }
    await mkdir(nested, { recursive: true })
    await writeFile(join(nested, 'too-deep.md'), 'unreachable body')
    const estimate = await service.estimatePathImport(dir)
    expect(estimate.kind).toBe('directory')
    expect(estimate.files).toBe(0)
    expect(estimate.bytes).toBe(0)
    expect(estimate.directories).toBe(9)
  }, 30_000)

  it('creates the same directory rows the path pre-scan counted at the depth cap', async () => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-path-depth-rows-'))
    dirs.push(dir)
    // Root + levels 1-8 are the reachable containers. A file inside level 8 is
    // imported; the level-9 container and its file must not create rows.
    let nested = dir
    for (let level = 1; level <= 10; level += 1) {
      nested = join(nested, `level-${level}`)
      await mkdir(nested)
      if (level === 8) await writeFile(join(nested, 'reachable.md'), 'reachable evidence body')
      if (level === 10) await writeFile(join(nested, 'too-deep.md'), 'unreachable body')
    }
    const base = await service.createBase({ name: 'depth-rows' })
    const estimate = await service.estimatePathImport(dir, base.id)
    const imported = await service.importFromPath(base.id, dir)
    expect(estimate).toMatchObject({ kind: 'directory', files: 1, directories: 9 })
    const documents = service.listDocuments(base.id)
    expect(documents.filter(document => document.sourceType === 'directory')).toHaveLength(estimate.directories)
    expect(documents.filter(document => document.sourceType === 'file')).toHaveLength(estimate.files)
    expect(imported.directories).toBe(estimate.directories)
    expect(imported.imported).toBe(estimate.files)
    // The estimate never counted a row past the cap, and the sync must not
    // create the empty level-9 container it would have refused to fill.
    expect(documents.some(document => document.title === 'level-9')).toBe(false)
    expect(imported.sync?.items.some(item => item.error?.code === 'max_depth')).toBe(true)
  }, 30_000)

  it.each(['docx', 'pdf'] as const)(
    'rejects a compressed %s whose actual extracted storage exceeds the limit',
    async (kind) => {
      const service = await mount()
      const dir = await mkdtemp(join(tmpdir(), `kb-quota-${kind}-`))
      dirs.push(dir)
      service.setUserControls('dave', { storageLimitBytes: 100_000 })
      const base = await service.createBase({ name: `compressed-${kind}` })
      // 210k characters of repeated text: the ZIP/Flate container is ~1-2 KB,
      // so the estimate pre-check passes easily; extraction and the vector term
      // push the actual document far past the 100 KB ceiling.
      const text = 'Compressed evidence sentence with enough words to survive extraction. '.repeat(3000)
      const bytes = kind === 'docx' ? await makeCompressedDocx(text) : makeCompressedPdf(text)
      const chunkSize = service.getConfigFor(base.id).chunkSize
      expect(bytes.length).toBeLessThan(10_000)
      expect(estimateFileStorageBytes(bytes.length, chunkSize)).toBeLessThan(100_000)
      const file = join(dir, `compressed.${kind}`)
      await writeFile(file, bytes)

      await expect(service.importFromPath(base.id, file, 'dave'))
        .rejects.toMatchObject({ status: 413, code: 'storage_quota_exceeded' })
      // The rejected import leaves no row, chunk, raw copy, or charged byte.
      expect(service.listDocuments(base.id)).toEqual([])
      expect((await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes ?? 0).toBe(0)
    },
    60_000,
  )

  it('shares one actual-storage ledger across parallel import jobs', async () => {
    const service = await mount()
    service.setUserControls('dave', { storageLimitBytes: 100_000 })
    const base = await service.createBase({ name: 'parallel-quota', config: { ownerId: 'dave' } })
    // Both reservations exist before either commit: the shared ledger (not the
    // per-job seed) is what stops two 20k-char uploads from both committing.
    const quotas = await Promise.all([
      service.beginStorageQuota('dave'),
      service.beginStorageQuota('dave'),
    ])
    expect(quotas[0]).toBeDefined()
    expect(quotas[1]).toBeDefined()
    const results = await Promise.allSettled([
      service.addTextDocument({ baseId: base.id, title: 'first.md', content: 'a'.repeat(20_000) }, quotas[0]),
      service.addTextDocument({ baseId: base.id, title: 'second.md', content: 'b'.repeat(20_000) }, quotas[1]),
    ])
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    expect(rejected.length).toBeGreaterThanOrEqual(1)
    expect(rejected[0]!.reason).toMatchObject({ status: 413, code: 'storage_quota_exceeded' })
    const usage = (await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes ?? 0
    expect(usage).toBeGreaterThan(0)
    expect(usage).toBeLessThanOrEqual(100_000)
    expect(service.listDocuments(base.id)).toHaveLength(1)
  }, 30_000)

  it('persists the failed rescan ID when initial quota measurement fails and allows a fresh run', async () => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-rescan-quota-'))
    dirs.push(dir)
    await writeFile(join(dir, 'source.txt'), 'Original file for a rescan')
    const base = await service.createBase({ name: 'rescan' })
    const source = (await service.importFromPath(base.id, dir, 'dave')).sourceId!
    const internals = service as unknown as {
      storageQuotaLedgers: Map<string, unknown>
      rawBytesOf(path?: string): Promise<number | undefined>
    }
    // Simulate a cold ledger on the first scan after service restart.
    internals.storageQuotaLedgers.delete('dave')
    const measure = vi.spyOn(internals, 'rawBytesOf').mockRejectedValueOnce(new Error('measurement failed'))
    try {
      expect(service.startDirectoryRescan(source, 'failed-run').active?.runId).toBe('failed-run')
      await vi.waitFor(() => expect(service.getDirectoryRescan(source).active).toBeUndefined())
      expect(service.getDocument(source).lastDirectorySync).toMatchObject({
        runId: 'failed-run', status: 'failed', failed: 1, error: expect.stringContaining('measurement failed'),
      })
      expect(service.startDirectoryRescan(source, 'failed-run').active).toBeUndefined()
      expect(service.startDirectoryRescan(source, 'new-run').active?.runId).toBe('new-run')
      await vi.waitFor(() => expect(service.getDirectoryRescan(source).active).toBeUndefined())
      expect(service.getDirectoryRescan(source).last).toMatchObject({ runId: 'new-run', failed: 0 })
    } finally { measure.mockRestore() }
  })

  it.each(['admission', 'commit'])('rejects a changed DOCX over the live quota at %s', async stage => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-quota-changed-docx-'))
    dirs.push(dir)
    service.setUserControls('dave', { storageLimitBytes: 100_000 })
    const base = await service.createBase({ name: 'changed-docx' })
    const file = join(dir, 'report.docx')
    await writeFile(file, await makeCompressedDocx('small evidence sentence '.repeat(100)))
    const first = await service.importFromPath(base.id, dir, 'dave')
    expect(first.kind).toBe('directory')
    expect(first.errors).toEqual([])
    const rootId = first.sourceId!
    const beforeDoc = service.listDocuments(base.id).find(document => document.sourceType === 'file')!
    const beforeDetail = service.getDocument(beforeDoc.id)
    expect(beforeDetail.rawText).toContain('small evidence sentence')
    expect(await service.getCitationText(beforeDoc.id, {})).toMatchObject({ format: 'text' })
    expect(beforeDetail.chunkCount).toBeGreaterThan(0)
    const beforeBytes = (await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes ?? 0
    expect(beforeBytes).toBeGreaterThan(0)
    expect(beforeBytes).toBeLessThan(100_000)

    // Replace the small source with a compressed DOCX that extracts to ~210k
    // characters. The estimate cannot see that; the rescan's actual-byte delta
    // must reject the change and keep the previously committed generation.
    await writeFile(file, await makeCompressedDocx('changed evidence sentence with enough words to survive extraction. '.repeat(3000)))
    const store = (service as unknown as { store: Store }).store
    const commit = store.commitDocumentGeneration.bind(store)
    const spy = vi.spyOn(store, 'commitDocumentGeneration')
    if (stage === 'commit') {
      service.setUserControls('dave', { storageLimitBytes: null })
      spy.mockImplementationOnce((...args) => {
        service.setUserControls('dave', { storageLimitBytes: 100_000 })
        return commit(...args)
      })
    }
    const rescan = await service.reindexDocument(rootId)
    if (stage === 'commit') expect(spy).toHaveBeenCalledOnce()
    spy.mockRestore()
    const failed = rescan.sync?.items.filter(item => item.action === 'failed') ?? []
    expect(failed).toHaveLength(1)
    expect(failed[0]?.error?.message).toContain('storage limit')
    expect(service.getDocument(beforeDoc.id).rawText).toContain('small evidence sentence')
    expect(service.getDocument(beforeDoc.id).chunkCount).toBe(beforeDoc.chunkCount)
    const afterBytes = (await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes ?? 0
    expect(afterBytes).toBe(beforeBytes)
    expect(afterBytes).toBeLessThanOrEqual(100_000)
  }, 60_000)

  it.each(['placeholder', 'extraction', 'publication'])('refunds a late quota rejection at %s', async stage => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-quota-late-'))
    dirs.push(dir)
    const base = await service.createBase({ name: 'late-limit' })
    const file = join(dir, 'sample.md')
    await writeFile(file, 'sample content for the live quota check')
    const store = (service as unknown as { store: Store }).store
    const lower = () => service.setUserControls('dave', { storageLimitBytes: 1 })
    const put = store.putDocument.bind(store)
    const commit = store.commitDocumentGeneration.bind(store)
    const row = vi.spyOn(store, 'putDocument').mockImplementation((...args) => {
      if (args[2] && stage === (args[0].charCount ? 'extraction' : 'placeholder')) lower()
      return put(...args)
    })
    const publish = vi.spyOn(store, 'commitDocumentGeneration').mockImplementation((...args) => {
      if (stage === 'publication') lower()
      return commit(...args)
    })
    try {
      await expect(service.importFromPath(base.id, file, 'dave')).rejects.toMatchObject({ code: 'storage_quota_exceeded' })
      expect(service.listDocuments(base.id)).toEqual([])
      expect((await service.beginStorageQuota('dave'))?.usedBytes).toBe(0)
    } finally {
      row.mockRestore()
      publish.mockRestore()
    }
  })

  it('charges 512-byte directory rows during import and rescan', async () => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-quota-directory-row-'))
    dirs.push(dir)
    const base = await service.createBase({ name: 'directory-row-quota' })

    // A ceiling below one 512-byte row rejects the root container itself.
    service.setUserControls('dave', { storageLimitBytes: 400 })
    await expect(service.importFromPath(base.id, dir, 'dave'))
      .rejects.toMatchObject({ status: 413, code: 'storage_quota_exceeded' })
    expect(service.listDocuments(base.id)).toEqual([])
    expect((await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes ?? 0).toBe(0)

    // With room for exactly one row the tree root imports, but a new child
    // directory discovered by the rescan is rejected and never persisted.
    service.setUserControls('dave', { storageLimitBytes: 700 })
    const imported = await service.importFromPath(base.id, dir, 'dave')
    expect(imported.errors).toEqual([])
    expect(service.listDocuments(base.id)).toHaveLength(1)
    expect((await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes).toBe(512)

    await mkdir(join(dir, 'nested'))
    const rescan = await service.reindexDocument(imported.sourceId!)
    expect(rescan.sync?.failed).toBe(1)
    expect(service.listDocuments(base.id)).toHaveLength(1)
    expect((await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes).toBe(512)
  }, 30_000)

  it('removes an over-quota uploaded document during background ingest', async () => {
    const service = await mount()
    service.setUserControls('dave', { storageLimitBytes: 100_000 })
    const base = await service.createBase({ name: 'compressed-upload' })
    const text = 'Compressed evidence sentence with enough words to survive extraction. '.repeat(3000)
    const bytes = await makeCompressedDocx(text)
    const quota = await service.beginStorageQuota('dave')
    expect(quota).toBeDefined()
    const accepted = await service.addFileDocument({
      baseId: base.id,
      fileName: 'compressed.docx',
      contentBase64: bytes.toString('base64'),
    }, quota)
    expect(accepted.id).toBeTruthy()
    await service.waitForIdle(30_000)
    // The queued ingest rejected at commit and cleaned the placeholder, raw
    // copy and staged chunks instead of leaving a charged, unsearchable row.
    expect(service.listDocuments(base.id)).toEqual([])
    expect((await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes ?? 0).toBe(0)
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    expect(store.listNotifications('dave')).toMatchObject([{ kind: 'import', title: 'Upload exceeded storage limit',
      body: expect.stringContaining('compressed.docx') }])
    expect(store.listNotifications('alice')).toEqual([])
  }, 60_000)

  it('credits a deleted document so a later import fits the same ceiling', async () => {
    const service = await mount()
    service.setUserControls('dave', { storageLimitBytes: 100_000 })
    const base = await service.createBase({ name: 'delete-credit', config: { ownerId: 'dave' } })
    await service.addTextDocument({
      baseId: base.id,
      title: 'first.md',
      content: 'a'.repeat(20_000),
    }, await service.beginStorageQuota('dave'))
    const document = service.listDocuments(base.id)[0]!
    const before = (await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes ?? 0
    expect(before).toBeGreaterThan(0)

    await service.deleteDocument(document.id)
    expect((await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes ?? 0).toBe(0)

    // Without the delete credit the shared ledger would still hold the first
    // document's bytes and reject this equally sized second import.
    await expect(service.addTextDocument({
      baseId: base.id,
      title: 'second.md',
      content: 'b'.repeat(20_000),
    }, await service.beginStorageQuota('dave'))).resolves.toBeTruthy()
    const after = (await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes ?? 0
    expect(after).toBeGreaterThan(0)
    expect(after).toBeLessThanOrEqual(100_000)
  }, 30_000)

  it('credits every document of a deleted base before the next import', async () => {
    const service = await mount()
    service.setUserControls('dave', { storageLimitBytes: 100_000 })
    const base = await service.createBase({ name: 'delete-base-credit', config: { ownerId: 'dave' } })
    await service.addTextDocument({
      baseId: base.id,
      title: 'only.md',
      content: 'c'.repeat(20_000),
    }, await service.beginStorageQuota('dave'))
    // A second base keeps some attributed bytes alive across the delete, so a
    // credit applied to a post-delete seed (which would zero the ledger) shows
    // up as a wrong usedBytes value below.
    const survivor = await service.createBase({ name: 'delete-base-survivor', config: { ownerId: 'dave' } })
    await service.addTextDocument({ baseId: survivor.id, title: 'survivor.md', content: 's'.repeat(500) }, await service.beginStorageQuota('dave'))

    await service.deleteBase(base.id)
    const remaining = (await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes ?? 0
    expect(remaining).toBeGreaterThan(0)
    expect((await service.beginStorageQuota('dave'))?.usedBytes).toBe(remaining)

    const replacement = await service.createBase({ name: 'delete-base-replacement', config: { ownerId: 'dave' } })
    await expect(service.addTextDocument({
      baseId: replacement.id,
      title: 'after-delete.md',
      content: 'd'.repeat(20_000),
    }, await service.beginStorageQuota('dave'))).resolves.toBeTruthy()
    expect((await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes ?? 0)
      .toBeLessThanOrEqual(100_000)
  }, 30_000)

  it('credits the importing account when a path-imported base is deleted', async () => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-delete-base-importer-'))
    dirs.push(dir)
    await writeFile(join(dir, 'evidence.md'), 'imported attribution '.repeat(1_000))
    service.setUserControls('dave', { storageLimitBytes: 100_000 })
    // The base is unowned (public attribution would normally apply); the
    // path import stamps Dave on every row, so the delete credit must follow
    // that marker instead of the owner bucket.
    const base = await service.createBase({ name: 'imported-base' })
    await service.importFromPath(base.id, dir, 'dave')
    const before = (await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes ?? 0
    expect(before).toBeGreaterThan(0)
    expect((await service.usageOverview()).users.find(user => user.userId === 'public')?.storageBytes ?? 0).toBe(0)

    await service.deleteBase(base.id)
    expect((await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes ?? 0).toBe(0)
    const replacement = await service.createBase({ name: 'imported-base-replacement' })
    await expect(service.importFromPath(replacement.id, dir, 'dave')).resolves.toBeTruthy()
    expect((await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes ?? 0)
      .toBeLessThanOrEqual(100_000)
  }, 30_000)

  it('preserves the prior upload and its exact charge after failed replacements', async () => {
    const service = await mount()
    service.setUserControls('dave', { storageLimitBytes: 50_000 })
    const base = await service.createBase({ name: 'atomic', config: { ownerId: 'dave' } })
    const quota = await service.beginStorageQuota('dave')
    const upload = (text: string) => service.addFileDocument({
      baseId: base.id, fileName: 'source.md', contentBase64: Buffer.from(text).toString('base64'), conflict: 'replace',
    }, quota)
    const old = await upload('previously published text')
    await service.waitForIdle()
    const charged = quota!.usedBytes
    await expect(upload('   ')).rejects.toThrow()
    await expect(upload('excess text '.repeat(4000))).rejects.toMatchObject({ status: 413 })
    expect(service.listDocuments(base.id).map(d => d.id)).toEqual([old.id])
    expect(service.getDocument(old.id).rawText).toContain('previously published text')
    expect(service.listChunks(old.id)[0]?.text).toContain('previously published text')
    expect(quota!.usedBytes).toBe(charged)
  })

  it('credits the replaced document before charging the replacement', async () => {
    const service = await mount()
    service.setUserControls('dave', { storageLimitBytes: 100_000 })
    const base = await service.createBase({ name: 'replace-credit', config: { ownerId: 'dave' } })
    const payload = (fill: string): string => Buffer.from(fill.repeat(20_000)).toString('base64')
    const first = await service.addFileDocument({
      baseId: base.id,
      fileName: 'same.md',
      contentBase64: payload('a'),
    }, await service.beginStorageQuota('dave'))
    await service.waitForIdle(30_000)
    const before = (await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes ?? 0
    expect(before).toBeGreaterThan(0)
    expect(service.listDocuments(base.id)).toHaveLength(1)

    const second = await service.addFileDocument({
      baseId: base.id,
      fileName: 'same.md',
      contentBase64: payload('b'),
      conflict: 'replace',
    }, await service.beginStorageQuota('dave'))
    await service.waitForIdle(30_000)
    const documents = service.listDocuments(base.id)
    // The replacement must keep one row and free the old row's bytes before
    // the new generation is charged; otherwise equal-sized files exceed 2x.
    expect(documents).toHaveLength(1)
    expect(documents[0]!.id).toBe(second.id)
    expect(() => service.getDocument(first.id)).toThrow('document not found')
    expect(service.getDocument(second.id)?.rawText).toContain('b'.repeat(20))
    const after = (await service.usageOverview()).users.find(user => user.userId === 'dave')?.storageBytes ?? 0
    expect(after).toBe(before)
    expect(after).toBeLessThanOrEqual(100_000)
  }, 60_000)
})
