import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fetchModel = vi.hoisted(() => vi.fn())
vi.mock('../src/knowledge/net.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/knowledge/net.js')>(), httpFetch: fetchModel,
}))
import { setLocalModelCacheDir } from '../src/knowledge/embed.js'
import { disposeOcrWorker, downloadOcrModels, getOcrModelStatus, removeOcrModels } from '../src/knowledge/ocr.js'

describe('OCR download lifecycle', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-ocr-download-'))
    setLocalModelCacheDir(root)
    fetchModel.mockReset()
  })
  afterEach(async () => {
    await removeOcrModels()
    setLocalModelCacheDir(undefined)
    await rm(root, { recursive: true, force: true })
  })

  it('cancels shared downloads and leaves no partial model after shutdown', async () => {
    let started!: () => void
    const downloading = new Promise<void>(resolve => { started = resolve })
    fetchModel.mockImplementation(async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      started()
    }))
    const pending = Promise.allSettled([downloadOcrModels(), downloadOcrModels()])
    await downloading
    expect(fetchModel).toHaveBeenCalledOnce()
    expect(getOcrModelStatus().status).toBe('downloading')
    await Promise.all([disposeOcrWorker(), disposeOcrWorker()])
    expect((await pending).every(result => result.status === 'rejected')).toBe(true)
    expect(getOcrModelStatus().status).toBe('idle')
    expect(await readdir(join(root, 'ocr'))).toEqual([])
  })

  it('rejects oversized mirror responses without downloading the full payload', async () => {
    fetchModel.mockResolvedValue(new Response('x', { headers: { 'content-length': '200000000' } }))
    await expect(downloadOcrModels()).rejects.toThrow('size limit')
    expect(getOcrModelStatus().status).toBe('error')
    expect(await readdir(join(root, 'ocr'))).toEqual([])
  })
})
