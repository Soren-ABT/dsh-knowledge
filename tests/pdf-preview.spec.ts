import { describe, expect, it, vi } from 'vitest'
import { readPreviewBlob } from '../src/ui/client/pdf-preview.js'

describe('PDF preview download limit', () => {
  it.each([undefined, '2', '100'])('cancels an oversized download with content length %s', async length => {
    const cancel = vi.fn()
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => controller.enqueue(new Uint8Array(3)))
    const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 })
    const response = new Response(body, { headers: length ? { 'content-length': length } : {} })
    expect(await readPreviewBlob(response, 5)).toBeUndefined()
    expect(pull).toHaveBeenCalledTimes(length === '100' ? 0 : 2)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(body.locked).toBe(false)
  })

  it('preserves the bytes and content type at the limit', async () => {
    const response = new Response('%PDF-', { headers: { 'content-type': 'application/pdf' } })
    const file = await readPreviewBlob(response, 5)
    expect(file?.type).toBe('application/pdf')
    expect(await file?.text()).toBe('%PDF-')
  })
})
