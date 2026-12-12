/**
 * Regression: a multi-page scanned PDF must carry the Ovis page number through
 * parsed blocks, chunk source spans, and the citation viewer. Before this, the
 * OCR path joined pages into one string and every citation opened page 1.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { Context } from '@deepseek-ai/cordis'
import type { Config } from '../src/knowledge/config.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import { disposeOvis, resetOvisInstallCache } from '../src/knowledge/ovis.js'
import { FakeTable } from './helpers/memory-kv-table.js'

// Keep the real worker pipes, process lifecycle and JSON protocol on all
// platforms. Only replace the Python interpreter for this fixture.
const worker = vi.hoisted(() => ({ path: '' }))
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn(command: string, args: string[], options: import('node:child_process').SpawnOptions) {
    if (command === worker.path && args[1] === 'ovisocr3_pipeline') {
      return actual.spawn(process.execPath, [command, ...args], options)
    }
    return actual.spawn(command, args, options)
  } }
})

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
const fibers: Array<{ dispose(): Promise<void> }> = []

afterEach(async () => {
  vi.unstubAllEnvs()
  disposeOvis()
  resetOvisInstallCache()
  for (const fiber of fibers.splice(0)) await fiber.dispose().catch(() => {})
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {})
})

/** A two-page PDF with no text layer, so the import falls through to OCR. */
function makeTwoPageScan(): Buffer {
  const contents = [
    'q 0.9 0.9 0.9 rg 0 0 612 792 re f Q\nq 0 0 0 rg 100 600 300 4 re f Q\n',
    'q 0.9 0.9 0.9 rg 0 0 612 792 re f Q\nq 0 0 0 rg 100 500 200 60 re S\n',
  ]
  const objects = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>'),
    Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>'),
    Buffer.from(`<< /Length ${contents[0]!.length} >>\nstream\n${contents[0]}\nendstream`),
    Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R >>'),
    Buffer.from(`<< /Length ${contents[1]!.length} >>\nstream\n${contents[1]}\nendstream`),
  ]
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n')]
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(Buffer.concat(chunks).length)
    chunks.push(Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]))
  })
  const xrefPos = Buffer.concat(chunks).length
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) xref += `${String(offset).padStart(10, '0')} 00000 n \n`
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`))
  return Buffer.concat(chunks)
}

/** Install the legacy OvisOCR3 layout with a worker that answers two pages. */
async function installFakeOvis(home: string): Promise<void> {
  const root = join(home, 'storages', 'knowledge-markdown-v1', 'ocr', 'ocr3')
  const release = join(root, 'releases', 'r1')
  await mkdir(join(release, 'venv', 'bin'), { recursive: true })
  await mkdir(join(release, 'package', 'ovisocr3_pipeline'), { recursive: true })
  await mkdir(join(root, 'models', 'm1'), { recursive: true })
  const script = `
const readline = require('node:readline')
const input = readline.createInterface({ input: process.stdin })
input.on('line', line => {
  let request
  try { request = JSON.parse(line) } catch { return }
  const page_results = [
    { page: 1, method: 'ovisocr3', finish_reason: 'stop', text: 'Refund policy applies to every purchase.' },
    { page: 2, method: 'ovisocr3', finish_reason: 'stop', text: 'Scanned appendix states the retention period is seven years.' },
  ]
  process.stdout.write(JSON.stringify({ version: 1, id: request.id, status: 'ok', pages: page_results.length, page_results, review_pages: [] }) + '\\n')
})
`
  const python = join(release, 'venv', 'bin', 'python')
  await writeFile(python, script, { mode: 0o755 })
  worker.path = python
  await writeFile(join(root, 'models', 'm1', 'ovisocr3-installed.json'), '{}')
  await writeFile(join(root, 'models', 'm1', 'model.safetensors'), 'fixture')
  await writeFile(join(release, 'package', 'ovisocr3_pipeline', 'cli.py'), '# fixture')
}

describe('OCR page boundaries -> citation page', () => {
  it.each([false, true])('resolves a page-2 citation without Prev/Next (external originals %s)', async externalOriginals => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-ocr-page-index-'))
    dirs.push(dir)
    // Keep tesseract out of this test: the PDF has no text layer, and the
    // citation-view OCR fallback must not wait on a real binary.
    const emptyBin = join(dir, 'empty-bin')
    await mkdir(emptyBin, { recursive: true })
    vi.stubEnv('PATH', emptyBin)
    vi.stubEnv('DSH_HOME', dir)
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    resetOvisInstallCache()
    await installFakeOvis(dir)

    const ctx = new Context()
    ctx.provide('webServer', { routes: [], register: () => () => {}, getOrigin: () => 'http://127.0.0.1:3097' })
    ctx.provide('storageDomain', { open: async () => fakeDomain() })
    const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, externalOriginals, chunkStorePath: join(dir, 'chunks.sqlite') })
    fibers.push(fiber)
    const knowledge = ctx.get('knowledge') as KnowledgeService

    const bytes = makeTwoPageScan()
    const base = await knowledge.createBase({ name: 'scans' })
    const file = join(dir, 'scan.pdf')
    if (externalOriginals) {
      await writeFile(file, bytes)
      await knowledge.importFileFromPath(base.id, file)
    }
    const doc = externalOriginals ? knowledge.listDocuments(base.id)[0]! : await knowledge.addFileDocument({
      baseId: base.id,
      fileName: 'scan.pdf',
      mimeType: 'application/pdf',
      contentBase64: bytes.toString('base64'),
    })
    await knowledge.waitForIdle()

    const chunks = knowledge.listChunks(doc.id)
    const pageTwo = chunks.find(chunk => chunk.text.includes('retention period'))
    expect(pageTwo, chunks.map(chunk => chunk.text).join(' | ')).toBeDefined()
    expect(pageTwo!.sourceSpans?.[0]?.pageIndex).toBe(1)
    // Markers are metadata: they must not leak into chunk text or rawText.
    expect(pageTwo!.text).not.toContain('<!-- page')
    expect(knowledge.getDocument(doc.id).rawText ?? '').not.toContain('<!-- page')

    // A direct lookup must work past any preview pagination limit and
    // cannot be used with a visible document to obtain another file's chunk.
    expect(knowledge.listChunks(doc.id, 1, 0, pageTwo!.id)).toEqual([pageTwo])
    expect(knowledge.listChunks('other-file', 1, 0, pageTwo!.id)).toEqual([])
    const view = await knowledge.getCitationView(doc.id, pageTwo!.id)
    expect(view.page).toBe(1)
    expect(view.pageCount).toBe(2)
    expect(view.kind).toBe('scan')
    if (externalOriginals) {
      expect(knowledge.getDocumentHeader(doc.id).rawFilePath).toBeUndefined()
      expect(await knowledge.getDocumentPageImage(doc.id, 1, view.revision)).toBeDefined()
      const other = Buffer.from(bytes)
      other[other.length - 1] ^= 1
      await writeFile(file, other)
      // The same image was just rendered. A cached image must not hide a replacement.
      await expect(knowledge.getDocumentPageImage(doc.id, 1, view.revision)).rejects.toThrow(/changed/)
      await expect(knowledge.getCitationView(doc.id, pageTwo!.id)).rejects.toThrow(/changed/)
      await rm(file)
      await expect(knowledge.getDocumentPageImage(doc.id, 1)).rejects.toThrow(/unavailable/)
    }
  }, 30_000)
})
