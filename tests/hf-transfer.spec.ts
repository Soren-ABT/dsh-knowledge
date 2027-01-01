import { describe, expect, it, vi } from 'vitest'
import { streamHubFile, weightProgress } from '../src/knowledge/hf-transfer.js'

const tag = '"immutable-object-1"'
function response(bytes = 'abc', overrides: Record<string, string> = {}, status = 200) {
  return new Response(bytes, { status, headers: {
    'accept-ranges': 'bytes', 'content-length': '6', etag: tag, ...overrides,
  } })
}

function partial(overrides: Record<string, string> = {}) {
  return response('def', { 'content-range': 'bytes 3-5/6', 'content-length': '3', ...overrides }, 206)
}

describe('Hub weight streaming', () => {
  it('ignores early JSON completions and accounts for ONNX external data', () => {
    const complete = { loaded: 50, total: 50 }
    const partial = { loaded: 10, total: 50 }
    const status = 'progress_total'
    expect(weightProgress({ status, files: { 'tokenizer.json': complete } })).toBeUndefined()
    expect(weightProgress({ status, files: { 'model.onnx': partial, 'config.json': complete } })).toBe(20)
    expect(weightProgress({ status, files: { 'model.onnx': complete, 'model.onnx_data': partial } })).toBe(60)
    expect(weightProgress({ status, files: { 'model.onnx': complete } })).toBe(99)
    expect(weightProgress({ status, files: { 'model.onnx': { loaded: 218, total: 0 } } })).toBe(0)
  })

  it('recovers after a stream error without duplicating bytes, credentials or requests', async () => {
    let pulls = 0
    const first = new Response(new ReadableStream({
      pull(controller) {
        if (++pulls === 1) controller.enqueue(new TextEncoder().encode('abc'))
        else controller.error(new Error('terminated'))
      },
    }), { headers: response().headers })
    const attempts: Headers[] = []
    const result = await streamHubFile({ headers: { 'x-test': 'same-request' } }, async headers => {
      attempts.push(new Headers(headers))
      return attempts.length === 1 ? first : partial()
    })
    expect(result.status).toBe(200)
    expect(result.headers.get('content-length')).toBe('6')
    expect(await result.text()).toBe('abcdef')
    expect(attempts).toHaveLength(2)
    expect(attempts[0].get('range')).toBeNull()
    expect(attempts[1].get('range')).toBe('bytes=3-5')
    expect(attempts[1].get('if-range')).toBe(tag)
    expect(attempts[1].get('x-test')).toBe('same-request')
    expect(attempts[1].get('accept-encoding')).toBe('identity')
  })

  it.each([
    ['ETag changed', () => partial({ etag: '"other"' })],
    ['offset changed', () => partial({ 'content-range': 'bytes 2-4/6' })],
    ['file length changed', () => partial({ 'content-range': 'bytes 3-5/7' })],
    ['server ignored Range', () => response('abcdef')],
    ['body length changed', () => partial({ 'content-length': '4' })],
    ['compressed response', () => partial({ 'content-encoding': 'gzip' })],
  ] as const)('refuses to combine incompatible bytes when %s', async (_, next) => {
    const request = vi.fn().mockResolvedValueOnce(response()).mockResolvedValueOnce(next())
    const result = await streamHubFile({}, request)
    await expect(result.arrayBuffer()).rejects.toThrow('changed or the server refused')
    expect(request).toHaveBeenCalledTimes(2)
  })

  it.each([{ etag: 'W/"weak"' }, { etag: '' }, { 'accept-ranges': 'none' }] as Array<Record<string, string>>)(
    'refuses to resume without a strong validator and range support %o', async headers => {
      const request = vi.fn().mockResolvedValueOnce(response('abc', headers))
      const result = await streamHubFile({}, request)
      await expect(result.text()).rejects.toThrow('cannot safely resume')
      expect(request).toHaveBeenCalledOnce()
    })

  it('stops a pending reconnect when canceled', async () => {
    const request = vi.fn().mockResolvedValueOnce(response())
    const result = await streamHubFile({}, request)
    const reader = result.body!.getReader()
    await reader.read()
    await reader.cancel()
    expect(request).toHaveBeenCalledOnce()
  })

  it('recovers from a failed connection before any bytes arrive', async () => {
    const request = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(response('abcdef'))
    const result = await streamHubFile({}, request)
    expect(await result.text()).toBe('abcdef')
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('does not retry ordinary HTTP errors or rewrap unknown-length streams', async () => {
    for (const input of [new Response('Not found', { status: 404 }), new Response('no length')]) {
      const request = vi.fn().mockResolvedValueOnce(input)
      expect(await streamHubFile({}, request)).toBe(input)
      expect(request).toHaveBeenCalledOnce()
    }
  })

  it('rejects oversized responses before they can reach the file cache', async () => {
    const result = await streamHubFile({}, async () => response('abcdefg'))
    await expect(result.text()).rejects.toThrow('larger than')
  })
})
