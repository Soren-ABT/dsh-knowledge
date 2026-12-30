import { describe, expect, it, vi } from 'vitest'
import { MAX_UPLOAD_BYTES, uploadBatches, uploadSelection } from '../src/ui/client/upload-batches.js'
import { FolderUpload } from '../src/ui/client/folder-upload.js'
import { OperationUnconfirmed, type KnowledgeApi } from '../src/ui/client/api.js'

describe('bounded browser uploads', () => {
  it.each([true, false])('rejects unsupported and oversized files before creating containers (%s)', tree => {
    const big = { name: 'a.pdf', size: MAX_UPLOAD_BYTES + 1, webkitRelativePath: 'folder/sub/a.pdf' }
    const invalid = { name: 'b.unknown', size: 3 }
    expect(uploadSelection([big, invalid, { name: 'empty.pdf', size: 0 }], new Set(['pdf']), tree)).toEqual({ accepted: [], oversized: [big], unsupported: 1, empty: 1 })
  })

  it('keeps the selected order and caps all requests including base64 expansion', () => {
    const files = Array.from({ length: 20 }, (_, i) => ({ id: i, size: (i + 1) * 1024 * 1024 }))
    const batches = uploadBatches(files)
    expect(batches.length).toBeGreaterThan(1)
    expect(batches.flat()).toEqual(files)
    for (const batch of batches) {
      expect(batch.reduce((total, file) => total + 4 * Math.ceil(file.size / 3), 0)).toBeLessThan(128 * 1024 * 1024)
    }
  })

  it('accepts the boundary, handles empty input and refuses an oversized file', () => {
    expect(uploadBatches([])).toEqual([])
    expect(uploadBatches([{ size: MAX_UPLOAD_BYTES }, { size: 1 }])).toHaveLength(2)
    expect(() => uploadBatches([{ size: MAX_UPLOAD_BYTES + 1 }])).toThrow(RangeError)
  })
})

describe('FolderUpload transfer state', () => {
  function fakeFile(name: string, rel: string): File {
    return { name, type: 'text/plain', webkitRelativePath: rel } as unknown as File
  }

  it('creates nested directories once and pauses cleanly on processing_paused without advancing cursor', async () => {
    const createDirectory = vi.fn().mockResolvedValueOnce({ id: 'dir-1' }).mockResolvedValueOnce({ id: 'dir-2' })
    const addFileDocument = vi.fn()
      .mockResolvedValueOnce({ id: 'd1', skipped: false })
      .mockRejectedValueOnce(Object.assign(new Error('paused'), { code: 'processing_paused' }))
    const api = { createDirectory, addFileDocument } as unknown as KnowledgeApi
    const job = new FolderUpload('base-1', undefined, [
      fakeFile('a.txt', 'root/sub/a.txt'),
      fakeFile('b.txt', 'root/sub/b.txt'),
    ])
    const counts = await job.submit(api, async () => 'YWJj', () => false)
    expect(counts.added).toBe(1)
    expect(job.remaining).toBe(1)
    expect(createDirectory).toHaveBeenCalledTimes(2)
  })

  it('halts without blind replay when an upload response is unconfirmed', async () => {
    const api = {
      createDirectory: vi.fn().mockResolvedValue({ id: 'dir-1' }),
      addFileDocument: vi.fn().mockRejectedValueOnce(new OperationUnconfirmed()),
    } as unknown as KnowledgeApi
    const job = new FolderUpload('base-1', undefined, [
      fakeFile('a.txt', 'root/a.txt'),
      fakeFile('b.txt', 'root/b.txt'),
    ])
    const counts = await job.submit(api, async () => 'YWJj', () => false)
    expect(counts.uncertainFile).toBe('root/a.txt')
    expect(counts.unsent).toBe(1)
    expect(job.remaining).toBe(0)
  })
})
