import { describe, expect, it, vi } from 'vitest'
import { readPreviewPdf } from '../src/ui/client/pdf-preview.js'

describe('bounded inline PDF reader', () => {
  it('cancels an advertised oversized response before reading any bytes', async () => {
    const cancel = vi.fn()
    const pull = vi.fn()
    const stream = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
    const response = new Response(stream, { headers: { 'Content-Length': '31' } })
    await expect(readPreviewPdf(response, 'too large', 'not a PDF', 30)).rejects.toThrow('too large')
    expect(pull).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('cancels a chunked transfer once the cap is crossed, including incorrect length headers', async () => {
    const cancel = vi.fn()
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) =>
      controller.enqueue(new TextEncoder().encode('%PDF-')))
    const stream = new ReadableStream({ pull, cancel }, { highWaterMark: 0 })
    const response = new Response(stream, { headers: { 'Content-Length': '1' } })
    await expect(readPreviewPdf(response, 'too large', 'not a PDF', 9)).rejects.toThrow('too large')
    expect(pull).toHaveBeenCalledTimes(2)
    expect(cancel).toHaveBeenCalledOnce()
    expect(stream.locked).toBe(false)
  })

  it('requires a valid header even for PDF MIME type and accepts raw PDF bytes from legacy hosts', async () => {
    const invalid = new Response('<!doctype html>', { headers: { 'Content-Type': 'application/pdf' } })
    await expect(readPreviewPdf(invalid, 'too large', 'not a PDF')).rejects.toThrow('not a PDF')
    const valid = new Response('%PDF-1.7', { headers: { 'Content-Type': 'application/octet-stream' } })
    const blob = await readPreviewPdf(valid, 'too large', 'not a PDF', 8)
    expect(blob.type).toBe('application/pdf')
    expect(await blob.text()).toBe('%PDF-1.7')
  })
})
