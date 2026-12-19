import { describe, expect, it } from 'vitest'
import { MAX_UPLOAD_BYTES, uploadBatches, uploadSelection } from '../src/ui/client/upload-batches.js'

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
