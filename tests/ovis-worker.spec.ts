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
import { disposeOvis, ovisOcrPdfPages, resetOvisInstallCache } from '../src/knowledge/ovis.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  disposeOvis()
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
  if (request === 1) {
    process.stdout.write(JSON.stringify({ id: message.id, status: 'error', error: { message: 'bad document' } }) + '\\n')
    return
  }
  process.stdout.write(JSON.stringify({ id: message.id, status: 'ok', page_results: [{ page: 1, text: 'recovered text' }], review_pages: [] }) + '\\n')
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
