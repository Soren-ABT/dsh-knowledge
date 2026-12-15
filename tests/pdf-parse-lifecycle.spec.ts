import { afterEach, describe, expect, it } from 'vitest'
import { PdfParseClient } from '../src/knowledge/pdf-parse-client.js'
import { parseDocumentBuffer } from '../src/knowledge/parse.js'

const clients: PdfParseClient[] = []
function client(idle = 60_000) {
  const value = new PdfParseClient(new URL('./fixtures/pdf-parse-worker.mjs', import.meta.url), idle, 5000)
  clients.push(value)
  return value
}
afterEach(async () => { await Promise.all(clients.splice(0).map(value => value.dispose())) })

describe('PDF parser lifecycle', () => {
  it('transfers one exact slice, keeps the caller buffer, and releases an idle worker', async () => {
    const value = client(75)
    const bytes = Buffer.from([0xaa, 0x01, 0x02, 0x03])
    const first = await value.parse(bytes.subarray(1, 3))
    expect(first).toMatch(/^\d+:2:0102$/)
    expect(bytes.toString('hex')).toBe('aa010203')
    expect(await value.parse(bytes.subarray(1, 3))).toEqual(first)
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(await value.parse(bytes.subarray(1, 3))).not.toEqual(first)
  })

  it('cancels active and queued tasks independently and recovers after a crash', async () => {
    const value = client()
    const active = new AbortController()
    const queued = new AbortController()
    const first = expect(value.parse(Buffer.from([255]), active.signal)).rejects.toBeInstanceOf(Error)
    const second = expect(value.parse(Buffer.from([255]), queued.signal)).rejects.toBeInstanceOf(Error)
    const survivor = value.parse(Buffer.from([1]))
    queued.abort(new Error('abort queued'))
    active.abort(new Error('abort active'))
    await Promise.all([first, second])
    await expect(survivor).resolves.toMatch(/:1:01$/)
    await expect(value.parse(Buffer.from([254]))).rejects.toThrow('exited')
    await expect(value.parse(Buffer.from([2]))).resolves.toMatch(/:1:02$/)
  })

  it('bounds waiters and drains active and pending jobs on shutdown', async () => {
    const value = client()
    const work = Promise.allSettled(Array.from({ length: 17 }, () => value.parse(Buffer.from([255]))))
    await expect(value.parse(Buffer.from([1]))).rejects.toThrow('queue is full')
    await Promise.all([value.dispose(), value.dispose()])
    expect((await work).every(result => result.status === 'rejected' && result.reason.message.includes('disposed'))).toBe(true)
    await expect(value.parse(Buffer.from([1]))).resolves.toMatch(/:1:01$/)
  })

  it('propagates cancellation through parseDocumentBuffer without loading another engine', async () => {
    const controller = new AbortController()
    const reason = new Error('cancel import')
    const task = parseDocumentBuffer(Buffer.from('invalid pdf'), 'demo.pdf', undefined, controller.signal)
    controller.abort(reason)
    await expect(task).rejects.toBe(reason)
    await expect(parseDocumentBuffer(Buffer.alloc(0), 'demo.pdf', undefined, controller.signal)).rejects.toBe(reason)
  })
})
