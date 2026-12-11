/**
 * The OvisOCR3 child is shared by every concurrent import. One document's
 * engine error must not kill the worker and fail the documents queued behind
 * it; only a genuinely dead child may be replaced, and unaffected callers are
 * retried on the replacement.
 */
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ocrPdfText } from '../src/knowledge/ocr.js'
import { disposeOvis, ovisOcrPdfPages, resetOvisInstallCache } from '../src/knowledge/ovis.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await disposeOvis()
  vi.unstubAllEnvs()
  resetOvisInstallCache()
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function fakeOvisInstall(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ovis-worker-'))
  cleanups.push(async () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const root = join(dir, 'storages', 'knowledge-markdown-v1', 'ocr', 'ocr3')
  const release = join(root, 'releases', 'r1')
  const bin = join(release, 'venv', 'bin')
  await mkdir(join(release, 'package', 'ovisocr3_pipeline'), { recursive: true })
  await mkdir(bin, { recursive: true })
  await mkdir(join(root, 'models', 'm1'), { recursive: true })
  await writeFile(join(root, 'models', 'm1', 'ovisocr3-installed.json'), '{}')
  await writeFile(join(bin, 'fake-worker.mjs'), `
import readline from 'node:readline'
const lines = readline.createInterface({ input: process.stdin })
let request = 0
lines.on('line', line => {
  const message = JSON.parse(line)
  request += 1
  if (process.env.OVIS_TEST_REPLY === 'hang') return
  if (process.env.OVIS_TEST_REPLY === 'null') { process.stdout.write('null\\n'); return }
  if (process.env.OVIS_TEST_REPLY) {
    process.stdout.write(JSON.stringify({ id: message.id, ...JSON.parse(process.env.OVIS_TEST_REPLY) }) + '\\n')
    return
  }
  if (request === 1) {
    process.stdout.write(JSON.stringify({ id: message.id, status: 'error', error: { message: 'bad document' } }) + '\\n')
    return
  }
  process.stdout.write(JSON.stringify({ id: message.id, status: 'ok', pages: 1, page_results: [{ page: 1, text: 'recovered text' }], review_pages: [] }) + '\\n')
})
`)
  const python = join(bin, 'python')
  await writeFile(python, '#!/bin/sh\nexec node "$(dirname "$0")/fake-worker.mjs"\n')
  await chmod(python, 0o755)
  vi.stubEnv('DSH_HOME', dir)
  resetOvisInstallCache()
  return dir
}

describe('shared OvisOCR3 worker lifecycle', () => {
  it('retires a hung active child on owner cancellation and lets a queued owner recover', async () => {
    if (process.platform === 'win32') return
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('OVIS_TEST_REPLY', 'hang')
    await fakeOvisInstall()
    const owner = new AbortController()
    const active = ovisOcrPdfPages(Buffer.from('scan'), owner.signal)
    const queued = ovisOcrPdfPages(Buffer.from('following'))
    await new Promise(resolve => setTimeout(resolve, 100))
    vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify({ status: 'ok', pages: 1, page_results: [{ page: 1, text: 'accepted' }] }))
    owner.abort()
    await expect(active).rejects.toMatchObject({ name: 'AbortError' })
    await expect(queued).resolves.toEqual([{ page: 1, text: 'accepted' }])
  }, 10_000)

  it.runIf(process.platform !== 'win32')('cancels queued work immediately without retiring the active owner', async () => {
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('OVIS_TEST_REPLY', 'hang')
    await fakeOvisInstall()
    const active = new AbortController()
    const pending = new AbortController()
    const first = ovisOcrPdfPages(Buffer.from('first'), active.signal).catch(error => error)
    const second = ovisOcrPdfPages(Buffer.from('second'), pending.signal)
    await new Promise(resolve => setTimeout(resolve, 50))
    pending.abort()
    await expect(second).rejects.toMatchObject({ name: 'AbortError' })
    active.abort()
    expect(await first).toMatchObject({ name: 'AbortError' })
  })

  it.runIf(process.platform !== 'win32')('refuses native watermark reuse as proof of OCR', async () => {
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify({ status: 'complete', pages: 1, page_results: [
      { page: 1, text: 'watermark'.repeat(32), method: 'native_pdf', finish_reason: 'stop' },
    ] }))
    await fakeOvisInstall()
    await expect(ocrPdfText(Buffer.from('mixed'), undefined, [{ text: 'watermark', scan: true }])).rejects.toMatchObject({ code: 'ocr_incomplete' })
  })

  it('requires a successful GPU probe when a reserve is configured', async () => {
    if (process.platform === 'win32') return
    const dir = await fakeOvisInstall()
    vi.stubEnv('NVIDIA_VISIBLE_DEVICES', 'all')
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '4096')
    vi.stubEnv('PATH', dir)
    await expect(ovisOcrPdfPages(Buffer.from('scan'))).rejects.toMatchObject({ code: 'ocr_gpu_busy' })
  })

  it('invalidates queued requests without resurrecting the worker on pause', async () => {
    if (process.platform === 'win32') return
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('OVIS_TEST_REPLY', 'hang')
    await fakeOvisInstall()
    const pending = Promise.allSettled(Array.from({ length: 3 }, () => ovisOcrPdfPages(Buffer.from('scan'))))
    await new Promise(resolve => setTimeout(resolve, 100))
    await disposeOvis()
    expect((await pending).map(item => item.status)).toEqual(['rejected', 'rejected', 'rejected'])
    vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify({ status: 'ok', pages: 1, page_results: [{ page: 1, text: 'new scan' }] }))
    expect(await ovisOcrPdfPages(Buffer.from('scan'))).toEqual([{ page: 1, text: 'new scan' }])
  }, 10_000)

  it.each([
    null,
    { pages: 1, page_results: [{ page: 1, text: 'no status' }] },
    { status: 'complete', page_results: [{ page: 1, text: 'no count' }] },
    { status: 'complete', pages: 1, page_results: [{ page: 1, text: '   ' }] },
    { status: 'complete', pages: 1, page_results: [{ page: 1, text: 'cut off', finish_reason: 'length' }] },
    { status: 'partial', review_pages: [1], page_results: [{ page: 1, text: 'incomplete' }] },
    { status: 'ok', pages: 2, page_results: [{ page: 1, text: 'missing' }] },
    { status: 'ok', page_results: [{ page: 2, text: 'duplicate' }, { page: 2, text: 'duplicate' }] },
  ])('rejects partial or inconsistent OCR reports %#', async reply => {
    if (process.platform === 'win32') return
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify(reply))
    await fakeOvisInstall()
    await expect(ovisOcrPdfPages(Buffer.from('scan'))).rejects.toMatchObject({ code: 'ocr_incomplete' })
  })

  it('checks the report against the PDF and preserves all native prose next to a scan', async () => {
    if (process.platform === 'win32') return
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify({ status: 'complete', pages: 2, page_results: [
      { page: 2, text: 'scan result', method: 'ovisocr3', finish_reason: 'stop' }, { page: 1, text: 'abbreviated' },
    ] }))
    await fakeOvisInstall()
    const pdf = Buffer.from('mixed')
    const native = [{ text: 'unaltered native paragraph', scan: false }, { text: 'footer', scan: true }]
    await expect(ocrPdfText(pdf, undefined, [...native, native[1]])).rejects.toMatchObject({ code: 'ocr_incomplete' })
    const text = await ocrPdfText(pdf, undefined, native)
    expect(text).toContain('unaltered native paragraph')
    expect(text).toContain('scan result\nfooter')
  })

  it('distinguishes an explicitly blank native page from a failed scan', async () => {
    if (process.platform === 'win32') return
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify({ status: 'complete', pages: 1, page_results: [
      { page: 1, text: '', method: 'native_pdf', finish_reason: 'stop' },
    ] }))
    await fakeOvisInstall()
    await expect(ovisOcrPdfPages(Buffer.from('blank'))).resolves.toEqual([{ page: 1, text: '' }])
  })

  it('keeps a live worker when one request fails and still serves the queued request', async () => {
    if (process.platform === 'win32') return
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    await fakeOvisInstall()
    const first = ovisOcrPdfPages(Buffer.from('%PDF-1.4 first'))
    const second = ovisOcrPdfPages(Buffer.from('%PDF-1.4 second'))
    const [firstResult, secondResult] = await Promise.allSettled([first, second])
    expect(firstResult.status).toBe('rejected')
    if (firstResult.status === 'rejected') {
      expect(String((firstResult.reason as Error).message)).toMatch(/bad document/)
    }
    expect(secondResult.status).toBe('fulfilled')
    if (secondResult.status === 'fulfilled') {
      expect(secondResult.value).toEqual([{ page: 1, text: 'recovered text' }])
    }
  }, 30_000)
})
