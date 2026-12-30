/**
 * The OvisOCR3 child is shared by every concurrent import. One document's
 * engine error must not kill the worker and fail the documents queued behind
 * it. Replace dead workers and release unverified workers after a failed
 * memory check before handling the next request.
 */
import { existsSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import { MultiLaneEmbedder } from '../src/knowledge/multilane-embed.js'
import { CudaDevice } from '../src/knowledge/cuda-device.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import type { Config } from '../src/knowledge/config.js'
import { nativeOwner, withNativeOwner } from '../src/knowledge/native-scope.js'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ocrPdfText } from '../src/knowledge/ocr.js'
import { disposeOvis, ocrIdleMs, ovisOcrPdfPages, releaseIdleOvisForEmbedding, resetOvisInstallCache, setOcrActivityListener, setOcrGpuHandoffClaimer } from '../src/knowledge/ovis.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  setOcrGpuHandoffClaimer(undefined)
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
  await writeFile(join(root, 'models', 'm1', 'model.safetensors'), 'fixture')
  await writeFile(join(release, 'package', 'ovisocr3_pipeline', 'cli.py'), '# fixture')
  await writeFile(join(bin, 'fake-worker.mjs'), `
import readline from 'node:readline'
import { existsSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
const lines = readline.createInterface({ input: process.stdin })
let request = 0
lines.on('line', async line => {
  const message = JSON.parse(line)
  request += 1
  const gate = process.env.OVIS_TEST_GATE
  if (gate) {
    writeFileSync(gate + '.started', String(process.pid))
    while (!existsSync(gate + '.release')) await delay(10)
  }
  if (process.env.OVIS_TEST_RPC) writeFileSync(process.env.OVIS_TEST_RPC, process.env.VLLM_RPC_BASE_PATH || '')
  if (process.env.OVIS_TEST_FORCE && !message.ocr_only) throw new Error('expected OCR-only request')
  if (process.env.OVIS_TEST_REPLIES) {
    const replies = JSON.parse(process.env.OVIS_TEST_REPLIES)
    const reply = replies[Math.min(request - 1, replies.length - 1)]
    if (process.env.OVIS_TEST_PIDS) {
      const { appendFileSync } = await import('node:fs')
      appendFileSync(process.env.OVIS_TEST_PIDS, String(process.pid) + '\\n')
    }
    process.stdout.write(JSON.stringify({ id: message.id, ...reply }) + '\\n')
    return
  }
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
  it('accepts zero and bounded integer OCR idle times, defaulting safely otherwise', () => {
    vi.stubEnv('DSH_KNOWLEDGE_OCR_IDLE_MS', undefined)
    expect(ocrIdleMs()).toBe(30_000)
    expect(ocrIdleMs('0')).toBe(0)
    expect(ocrIdleMs('120000')).toBe(120000)
    for (const value of ['', ' ', '-1', 'NaN', '1.5', '2147483648']) expect(ocrIdleMs(value)).toBe(30_000)
  })

  it.runIf(process.platform !== 'win32')('zero keeps a verified worker until explicit unload, then a timed worker expires', async () => {
    const root = await fakeOvisInstall()
    const gate = join(root, 'timer')
    await writeFile(gate + '.release', '')
    vi.stubEnv('OVIS_TEST_GATE', gate)
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('DSH_KNOWLEDGE_OCR_IDLE_MS', '0')
    vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify({ status: 'complete', pages: 1, native_pages: 0,
      page_results: [{ page: 1, text: 'exact', method: 'ovisocr3', finish_reason: 'stop' }] }))
    const activity = vi.fn()
    const off = setOcrActivityListener(activity)
    try {
      await ovisOcrPdfPages(Buffer.from('scan'))
      const pid = await readFile(gate + '.started', 'utf8')
      expect(await releaseIdleOvisForEmbedding(() => true)).toBe(false)
      await new Promise(resolve => setTimeout(resolve, 60))
      await ovisOcrPdfPages(Buffer.from('scan'))
      expect(await readFile(gate + '.started', 'utf8')).toBe(pid)
      await disposeOvis()
      expect(activity).toHaveBeenLastCalledWith(false, 'cold')
      vi.stubEnv('DSH_KNOWLEDGE_OCR_IDLE_MS', '50')
      await ovisOcrPdfPages(Buffer.from('scan'))
      expect(activity).toHaveBeenLastCalledWith(false, 'resident')
      await vi.waitFor(() => expect(activity).toHaveBeenLastCalledWith(false, 'cold'), { timeout: 3000 })
    } finally { off() }
  })

  it.runIf(process.platform !== 'win32')('releases only the owning idle OCR worker for pending embeddings', async () => {
    const root = await fakeOvisInstall()
    const gate = join(root, 'idle')
    await writeFile(gate + '.release', '')
    vi.stubEnv('OVIS_TEST_GATE', gate)
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('DSH_KNOWLEDGE_OCR_IDLE_MS', '180000')
    vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify({ status: 'complete', pages: 1, native_pages: 0,
      page_results: [{ page: 1, text: 'exact', method: 'ovisocr3', finish_reason: 'stop' }] }))
    const activity = vi.fn()
    const off = setOcrActivityListener(activity)
    const controller = new AbortController()
    try {
      await ovisOcrPdfPages(Buffer.from('first'))
      const pid = await readFile(gate + '.started', 'utf8')
      expect(await withNativeOwner(new Map(), () => releaseIdleOvisForEmbedding(() => true))).toBe(false)
      expect(await releaseIdleOvisForEmbedding(() => false)).toBe(false)
      await rm(gate + '.release')
      // Queue another scan in the gap between acquiring the slot and
      // committing to shutdown, before OCR has published active status.
      const release = releaseIdleOvisForEmbedding(() => true)
      const scan = ovisOcrPdfPages(Buffer.from('second'), controller.signal)
      void scan.catch(() => {})
      expect(await release).toBe(false)
      await vi.waitFor(() => expect(activity).toHaveBeenLastCalledWith(true, 'resident'))
      expect(await releaseIdleOvisForEmbedding(() => true)).toBe(false)
      await writeFile(gate + '.release', '')
      await expect(scan).resolves.toHaveLength(1)
      expect(await readFile(gate + '.started', 'utf8')).toBe(pid)
      expect(await releaseIdleOvisForEmbedding(() => true)).toBe(true)
      expect(activity.mock.calls.slice(-2)).toEqual([[false, 'unknown'], [false, 'cold']])
      expect(await releaseIdleOvisForEmbedding(() => true)).toBe(false)
      await ovisOcrPdfPages(Buffer.from('third'))
      expect(await readFile(gate + '.started', 'utf8')).not.toBe(pid)
    } finally { controller.abort(); off() }
  })

  it.runIf(process.platform === 'linux')('keeps IPC sockets short and private even under a long temporary path', async () => {
    const dir = await fakeOvisInstall()
    const tmp = join(dir, 'long'.repeat(28))
    await mkdir(tmp)
    vi.stubEnv('TMPDIR', tmp)
    vi.stubEnv('VLLM_RPC_BASE_PATH', undefined)
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('OVIS_TEST_RPC', join(dir, 'rpc'))
    vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify({ status: 'ok', pages: 1, page_results: [{ page: 1, text: 'text' }] }))
    await ovisOcrPdfPages(Buffer.from('scan'))
    const ipc = await readFile(join(dir, 'rpc'), 'utf8')
    expect(ipc).toMatch(/^\/tmp\/kb-ocr-/)
    expect(Buffer.byteLength(ipc) + 37).toBeLessThanOrEqual(107)
    expect(existsSync(ipc)).toBe(true)
    await disposeOvis()
    expect(existsSync(ipc)).toBe(false)
  })

  it.runIf(process.platform !== 'win32')('preserves an active scan and its CPU cache across another mount pausing and unloading', async () => {
    const root = await fakeOvisInstall()
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify({ status: 'ok', native_pages: 0, pages: 1, page_results: [{ page: 1, text: 'kept running' }] }))
    const gate = join(root, 'scan')
    vi.stubEnv('OVIS_TEST_GATE', gate)
    async function mount(id: string) {
      const ctx = new Context()
      ctx.provide('webServer', { register() { return () => {} } })
      const fiber = await ctx.plugin(KnowledgeService, { embeddingProvider: 'none', embeddingModel: '', rerankModel: '',
        chunkStorePath: join(root, id + '.sqlite'), localModelCacheDir: join(root, id), searchMode: 'auto' } as Config)
      const service = ctx.get('knowledge') as unknown as KnowledgeService
      await service.whenReady()
      return { fiber, service }
    }
    const first = await mount('first')
    const second = await mount('second')
    const controller = new AbortController()
    let closedFirst = false
    let closedSecond = false
    const original = vi.fn()
    const stopOriginal = setOcrActivityListener(original)
    const recognition = withNativeOwner(second.service[nativeOwner], () => ovisOcrPdfPages(Buffer.from('scan'), controller.signal))
    void recognition.catch(() => {})
    const late = vi.fn()
    let stopLate = () => {}
    try {
      await vi.waitFor(() => { expect(existsSync(gate + '.started')).toBe(true) }, { timeout: 4_000 })
      expect(original).toHaveBeenLastCalledWith(true, 'cold')
      stopLate = setOcrActivityListener(late)
      expect(late).toHaveBeenLastCalledWith(true, 'cold')
      const caches = await Promise.all([first.service.prepareLocalModelCacheDirectory(), second.service.prepareLocalModelCacheDirectory()])
      expect(caches.map(item => item.path)).toEqual([join(root, 'first'), join(root, 'second')])
      await first.fiber.dispose()
      closedFirst = true
      expect(original).toHaveBeenLastCalledWith(true, 'cold')
      await writeFile(gate + '.release', '')
      await expect(recognition).resolves.toEqual([{ page: 1, text: 'kept running' }])
      // The legacy reply omits the recognition method. Neither listener
      // may treat the surviving child as a confirmed warm allocation.
      expect(original).toHaveBeenLastCalledWith(false, 'unknown')
      expect(late).toHaveBeenLastCalledWith(false, 'unknown')
      await second.fiber.dispose()
      closedSecond = true
      expect(original).toHaveBeenLastCalledWith(false, 'cold')
      expect(late).toHaveBeenLastCalledWith(false, 'cold')
    } finally {
      controller.abort()
      stopOriginal()
      stopLate()
      await recognition.catch(() => {})
      if (!closedFirst) await first.fiber.dispose()
      if (!closedSecond) await second.fiber.dispose()
    }
  }, 15_000)

  it.runIf(process.platform !== 'win32')('releases the resident model before another mount loads its engine on the same GPU', async () => {
    const root = await fakeOvisInstall()
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify({ status: 'ok', pages: 1, page_results: [{ page: 1, text: 'complete' }] }))
    const a = new Map(), b = new Map()
    const first = join(root, 'first'), second = join(root, 'second')
    const controller = new AbortController()
    const recognize = (owner: Map<object, unknown>) => withNativeOwner(owner, () => ovisOcrPdfPages(Buffer.from('document'), controller.signal))
    vi.stubEnv('OVIS_TEST_GATE', first)
    const firstResult = recognize(a)
    void firstResult.catch(() => {})
    try {
      await vi.waitFor(() => expect(existsSync(first + '.started')).toBe(true), { timeout: 4_000 })
      const firstPid = Number(await readFile(first + '.started', 'utf8'))
      vi.stubEnv('OVIS_TEST_GATE', second)
      const secondResult = recognize(b)
      void secondResult.catch(() => {})
      expect(existsSync(second + '.started')).toBe(false)
      await writeFile(first + '.release', '')
      await expect(firstResult).resolves.toHaveLength(1)
      await vi.waitFor(() => expect(existsSync(second + '.started')).toBe(true), { timeout: 4_000 })
      expect(() => process.kill(firstPid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
      await writeFile(second + '.release', '')
      await expect(secondResult).resolves.toHaveLength(1)
    } finally {
      controller.abort()
      await Promise.all([a, b].map(owner => withNativeOwner(owner, disposeOvis)))
    }
  }, 15_000)

  it.skipIf(process.platform === 'win32')('retires a hung active child on owner cancellation and lets a queued owner recover', async () => {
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

  it.skipIf(process.platform === 'win32').each(['native_pdf', 'unknown', 'short', 'complete'])('requires complete OCR after both page readers fail (%s)', async kind => {
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('OVIS_TEST_FORCE', '1')
    const verified = { method: 'ovisocr3', finish_reason: 'stop' }
    const second = kind === 'unknown' ? {} : kind === 'native_pdf' ? { ...verified, method: kind } : verified
    const rows = [{ page: 1, text: 'first scan', ...verified }, { page: 2, text: 'second scan', ...second }]
    if (kind === 'short') rows.pop()
    vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify({ status: 'complete', pages: rows.length, page_results: rows }))
    await fakeOvisInstall()
    const result = ocrPdfText(Buffer.from('failed readers'), undefined, undefined, undefined, { repair: true, pageCount: 2 })
    if (kind === 'complete') await expect(result).resolves.toMatch(/first scan[\s\S]+second scan/)
    else await expect(result).rejects.toMatchObject({ code: 'ocr_incomplete' })
  })

  it.skipIf(process.platform === 'win32').each([0, -1, 0.5, 2])('rejects inconsistent native counts (%s) and checks memory again', async native_pages => {
    await fakeOvisInstall()
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '4096')
    vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify({
      status: 'complete', pages: 1, native_pages,
      page_results: [{ page: 1, text: 'native', method: 'native_pdf', finish_reason: 'stop' }],
    }))
    const probe = vi.spyOn(CudaDevice.prototype, 'freeMiB').mockResolvedValue(8192)
    try {
      await expect(ovisOcrPdfPages(Buffer.from('first'))).rejects.toMatchObject({ code: 'ocr_incomplete' })
      probe.mockResolvedValue(3000)
      await expect(ovisOcrPdfPages(Buffer.from('second'))).rejects.toMatchObject({ code: 'ocr_gpu_busy' })
    } finally { probe.mockRestore() }
  })

  it.skipIf(process.platform === 'win32').each(['native', 'error', 'resident'])('checks the CUDA reserve after a %s response from a live child', async kind => {
    await fakeOvisInstall()
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '4096')
    if (kind !== 'error') vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify({
      status: 'complete', pages: 1, native_pages: kind === 'native' ? 1 : 0,
      page_results: [{ page: 1, text: 'result', method: kind === 'native' ? 'native_pdf' : 'ovisocr3', finish_reason: 'stop' }],
    }))
    const probe = vi.spyOn(CudaDevice.prototype, 'freeMiB').mockResolvedValueOnce(8192).mockRejectedValue(new Error('unavailable'))
    const pool = new MultiLaneEmbedder({
      python: process.execPath, modelDir: '/fixture', workerPath: '/fixture/worker', lanes: 'main',
      cuda: { python: process.execPath, workerPath: '/fixture/worker', modelDir: '/fixture' },
      mainGpuMinFreeMiB: 2048, freeMainGpuMemory: async () => 15000,
      logger: { warn: () => {}, info: () => {} },
    })
    const activity = vi.fn(pool.setOcrActive.bind(pool))
    const stop = setOcrActivityListener(activity)
    try {
      const first = ovisOcrPdfPages(Buffer.from('first'))
      if (kind === 'error') await expect(first).rejects.toThrow(/bad document/)
      else await first
      expect(activity).toHaveBeenLastCalledWith(false, kind === 'error' ? 'unknown' : kind === 'native' ? 'cold' : 'resident')
      expect(pool.status().mainGpuAllowed).toBe(kind !== 'error')
      const second = ovisOcrPdfPages(Buffer.from('second'))
      if (kind === 'resident') {
        await expect(second).resolves.toHaveLength(1)
        expect(probe).toHaveBeenCalledTimes(1)
      } else {
        await expect(second).rejects.toMatchObject({ code: 'ocr_gpu_busy' })
        expect(probe.mock.contexts[1]).toBe(probe.mock.contexts[0])
      }
      await disposeOvis()
      expect(pool.status().mainGpuAllowed).toBe(true)
    } finally { stop(); probe.mockRestore(); await pool.dispose() }
  })

  it.runIf(process.platform !== 'win32')('releases an unverified engine after a failed admission even with queued scans', async () => {
    await fakeOvisInstall()
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '4096')
    const probe = vi.spyOn(CudaDevice.prototype, 'freeMiB')
      .mockResolvedValueOnce(8192).mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(8192)
    try {
      await expect(ovisOcrPdfPages(Buffer.from('bad'))).rejects.toThrow(/bad document/)
      vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify({ status: 'complete', pages: 1,
        page_results: [{ page: 1, text: 'new engine', method: 'ovisocr3', finish_reason: 'stop' }] }))
      const [blocked, next] = await Promise.allSettled(['busy', 'next'].map(name => ovisOcrPdfPages(Buffer.from(name))))
      expect(blocked).toMatchObject({ status: 'rejected', reason: { code: 'ocr_gpu_busy' } })
      expect(next).toMatchObject({ status: 'fulfilled', value: [{ text: 'new engine' }] })
      expect(probe.mock.contexts[2]).not.toBe(probe.mock.contexts[0])
    } finally { probe.mockRestore() }
  })

  it.skipIf(process.platform === 'win32')('requires a successful GPU probe when a reserve is configured', async () => {
    const dir = await fakeOvisInstall()
    vi.stubEnv('NVIDIA_VISIBLE_DEVICES', 'all')
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '4096')
    vi.stubEnv('PATH', dir)
    await expect(ovisOcrPdfPages(Buffer.from('scan'))).rejects.toMatchObject({ code: 'ocr_gpu_busy' })
  })

  it.skipIf(process.platform === 'win32')('invalidates queued requests without resurrecting the worker on pause', async () => {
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

  it.skipIf(process.platform === 'win32').each([
    null,
    { pages: 1, page_results: [{ page: 1, text: 'no status' }] },
    { status: 'complete', page_results: [{ page: 1, text: 'no count' }] },
    { status: 'complete', pages: 1, page_results: [{ page: 1, text: '   ' }] },
    { status: 'complete', pages: 1, page_results: [{ page: 1, text: 'cut off', finish_reason: 'length' }] },
    { status: 'partial', review_pages: [1], page_results: [{ page: 1, text: 'incomplete' }] },
    { status: 'ok', pages: 2, page_results: [{ page: 1, text: 'missing' }] },
    { status: 'ok', page_results: [{ page: 2, text: 'duplicate' }, { page: 2, text: 'duplicate' }] },
  ])('rejects partial or inconsistent OCR reports %#', async reply => {
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify(reply))
    await fakeOvisInstall()
    await expect(ovisOcrPdfPages(Buffer.from('scan'))).rejects.toMatchObject({ code: 'ocr_incomplete' })
  })

  it.skipIf(process.platform === 'win32').each([
    ['review_required', { status: 'complete', pages: 1, review_required: true, page_results: [{ page: 1, text: 'needs review', method: 'ovisocr3', finish_reason: 'stop' }] }, false],
    ['finish_reason length', { status: 'complete', pages: 1, page_results: [{ page: 1, text: 'truncated', method: 'ovisocr3', finish_reason: 'length' }] }, false],
    ['blank page', { status: 'complete', pages: 1, page_results: [{ page: 1, text: '   ', method: 'ovisocr3', finish_reason: 'stop' }] }, true],
  ])('keeps the shared worker alive after a document-level error (%s)', async (_label, badReply, force) => {
    const root = await fakeOvisInstall()
    const pidLog = join(root, 'pids.txt')
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('OVIS_TEST_PIDS', pidLog)
    const okReply = { status: 'complete', pages: 1, native_pages: 0, page_results: [{ page: 1, text: 'healthy page', method: 'ovisocr3', finish_reason: 'stop' }] }
    vi.stubEnv('OVIS_TEST_REPLIES', JSON.stringify([okReply, badReply, okReply]))
    expect(await ovisOcrPdfPages(Buffer.from('doc-1'))).toEqual([{ page: 1, text: 'healthy page', verifiedOcr: true }])
    await expect(ovisOcrPdfPages(Buffer.from('doc-2'), undefined, force ? new Set([1]) : new Set(), force)).rejects.toMatchObject({ code: 'ocr_incomplete' })
    expect(await ovisOcrPdfPages(Buffer.from('doc-3'))).toEqual([{ page: 1, text: 'healthy page', verifiedOcr: true }])
    const pids = (await readFile(pidLog, 'utf8')).trim().split('\n')
    expect(pids).toHaveLength(3)
    expect(new Set(pids).size).toBe(1)
  })

  it.skipIf(process.platform === 'win32')('uses the injectable GPU handoff claimer when DSH_KNOWLEDGE_OCR_GPU_LOCK is set', async () => {
    const root = await fakeOvisInstall()
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('DSH_KNOWLEDGE_OCR_GPU_LOCK', join(root, 'gpu.lock'))
    vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify({ status: 'ok', pages: 1, page_results: [{ page: 1, text: 'locked scan' }] }))
    const release = vi.fn()
    const claim = vi.fn(async () => release)
    setOcrGpuHandoffClaimer(claim)
    expect(await ovisOcrPdfPages(Buffer.from('scan'))).toEqual([{ page: 1, text: 'locked scan' }])
    expect(claim).toHaveBeenCalledOnce()
    await disposeOvis()
    expect(release).toHaveBeenCalledOnce()
  })

  it.skipIf(process.platform === 'win32').each([
    ['Policy 8\nScanned body\nPage 1', 'Policy 8\nScanned body\nPage 1'],
    ['Scanned body\nPage 1', 'Policy 8\nScanned body\nPage 1'],
    ['Policy 8\nScanned body', 'Policy 8\nScanned body\nPage 1'],
    ['# Policy 8\nScanned body\nPage 10', '# Policy 8\nScanned body\nPage 10\nPage 1'],
  ])('merges native lines around a scanned body once (%#)', async (recognized, expected) => {
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify({ status: 'complete', pages: 1, page_results: [
      { page: 1, text: recognized, method: 'ovisocr3', finish_reason: 'stop' },
    ] }))
    await fakeOvisInstall()
    const merged = await ocrPdfText(Buffer.from('mixed'), undefined, [{ text: 'Policy 8\r\nPage 1', scan: true }])
    expect(merged).not.toContain('<!-- dsh-page:')
    expect(merged).toBe(expected)
  })

  it.skipIf(process.platform === 'win32')('uses only verified OCR results to repair fragmented native pages', async () => {
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify({ status: 'complete', pages: 4, page_results: [
      { page: 1, text: 'unverified legacy' },
      { page: 2, text: 'unverified native', method: 'native_pdf', finish_reason: 'stop' },
      { page: 3, text: 'unverified completion', method: 'ovisocr3' },
      { page: 4, text: 'verified repair', method: 'ovisocr3', finish_reason: 'stop' },
    ] }))
    await fakeOvisInstall()
    const originals = ['first native', 'second native', 'third native', 'fourth native'].map(text => ({ text, scan: false }))
    const text = await ocrPdfText(Buffer.from('short'), undefined, originals, undefined, { repair: true })
    for (const original of originals.slice(0, 3)) expect(text).toContain(original.text)
    expect(text).toContain('verified repair')
    expect(text).not.toContain('unverified')
    expect(text).not.toContain('fourth native')
  })

  it.skipIf(process.platform === 'win32')('checks the report against the PDF and preserves all native prose next to a scan', async () => {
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

  it.skipIf(process.platform === 'win32')('distinguishes an explicitly blank native page from a failed scan', async () => {
    vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '0')
    vi.stubEnv('OVIS_TEST_REPLY', JSON.stringify({ status: 'complete', pages: 1, page_results: [
      { page: 1, text: '', method: 'native_pdf', finish_reason: 'stop' },
    ] }))
    await fakeOvisInstall()
    await expect(ovisOcrPdfPages(Buffer.from('blank'))).resolves.toEqual([{ page: 1, text: '' }])
  })

  it.skipIf(process.platform === 'win32')('keeps a live worker when one request fails and still serves the queued request', async () => {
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
