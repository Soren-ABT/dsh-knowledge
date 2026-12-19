import { afterEach, describe, expect, it, vi } from 'vitest'
import { embedTexts } from '../src/knowledge/embed.js'

describe('embedding provider URL defaults', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('preserves query strings on OpenAI and both Ollama endpoints', async () => {
    const root = 'http://127.0.0.1:11434/v1'
    const query = '?tenant=A%20B&version=2/'
    const request = vi.fn().mockResolvedValueOnce(Response.json({ data: [{ index: 0, embedding: [1, 2] }] }))
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(Response.json({ embedding: [1, 2] }))
    vi.stubGlobal('fetch', request)
    for (const provider of ['openai', 'ollama'] as const) {
      await embedTexts(provider, root + '/' + query, 'model', '', ['hello'])
    }
    expect(request.mock.calls.map(call => call[0])).toEqual(
      ['/embeddings', '/api/embed', '/api/embeddings'].map(path => root + path + query))
  })

  it('uses the local Ollama endpoint when the configured base URL is empty', async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ embeddings: [[0.25, 0.75]] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    const vectors = await embedTexts('ollama', '   ', 'nomic-embed-text', '', ['hello'])
    expect(vectors[0]?.[0]).toBeCloseTo(0.316227766)
    expect(vectors[0]?.[1]).toBeCloseTo(0.948683298)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:11434/api/embed')
  })

  it('continues to reject an empty OpenAI-compatible base URL', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(embedTexts('openai', ' ', 'text-embedding-3-small', '', ['hello']))
      .rejects.toThrow('embedding base URL is empty')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(['openai', 'ollama'] as const)('repairs malformed text before sending a %s embedding request', async provider => {
    const texts = Object.freeze(['before\uD83Dafter', 'valid📝and\uDCDDtail'])
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify(
      provider === 'openai' ? { data: [{ embedding: [1, 0] }, { embedding: [0, 1] }] } : { embeddings: [[1, 0], [0, 1]] },
    ), { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(embedTexts(provider, 'http://127.0.0.1:11434', 'model', 'key', texts)).resolves.toEqual([[1, 0], [0, 1]])
    const request = fetchMock.mock.calls[0]?.[1]
    expect(JSON.parse(request?.body as string)).toEqual({ model: 'model', input: ['before\uFFFDafter', 'valid📝and\uFFFDtail'] })
    expect(texts).toEqual(['before\uD83Dafter', 'valid📝and\uDCDDtail'])
  })

  it('restores indexed provider order and rejects ambiguous assignments', async () => {
    const request = (data: unknown[]) => {
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data })))
      return embedTexts('openai', 'http://127.0.0.1:11434', 'model', '', ['a', 'b'])
    }
    const last = { index: 1, embedding: [0, 2] }
    await expect(request([last, { index: 0, embedding: [3, 0] }])).resolves.toEqual([[1, 0], [0, 1]])
    for (const index of [undefined, -1, 1, 2, 0.5]) {
      await expect(request([last, { index, embedding: [1, 0] }])).rejects.toThrow(/indices/)
    }
  })

  it.each(['openai', 'ollama', 'legacy'] as const)('rejects mixed vector dimensions from %s', async provider => {
    const request = vi.fn()
    if (provider === 'legacy') {
      request.mockResolvedValueOnce(new Response('', { status: 404 }))
        .mockResolvedValueOnce(Response.json({ embedding: [1, 0] }))
        .mockResolvedValueOnce(Response.json({ embedding: [1] }))
    } else {
      request.mockResolvedValueOnce(Response.json({
        data: [{ index: 1, embedding: [1, 0] }, { index: 0, embedding: [1] }],
        embeddings: [[1, 0], [1]],
      }))
    }
    vi.stubGlobal('fetch', request)
    await expect(embedTexts(provider === 'legacy' ? 'ollama' : provider, 'http://127.0.0.1:11434', 'model', '', ['a', 'b']))
      .rejects.toMatchObject({ code: 'dimension_mismatch' })
  })

  it('rechecks permission before sending each legacy Ollama prompt', async () => {
    const request = vi.fn().mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(Response.json({ embedding: [1, 0] }))
    vi.stubGlobal('fetch', request)
    const check = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('access changed'))
    await expect(embedTexts('ollama', '', 'model', '', ['a', 'b'], undefined, undefined, undefined, 'bulk', check))
      .rejects.toThrow('access changed')
    expect(request).toHaveBeenCalledTimes(2)
    expect(JSON.parse(request.mock.calls[1][1].body).prompt).toBe('a')
  })

  it.each(['openai', 'ollama'] as const)('rejects unusable %s vectors before normalization', async provider => {
    for (const embedding of [[0, 0], ['5', 2], [null, 1], [1e308, 1e308], []]) {
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [{ embedding }], embeddings: [embedding] })))
      await expect(embedTexts(provider, 'http://127.0.0.1:11434', 'model', '', ['a'])).rejects.toThrow(/vector/)
    }
  })

  it('rejects an unbounded embedding response body before buffering it', async () => {
    const huge = JSON.stringify({ data: [], padding: 'x'.repeat(8 * 1024 * 1024 + 1) })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(huge, { status: 200, headers: { 'content-type': 'application/json' } })))

    await expect(embedTexts('openai', 'http://127.0.0.1:11434', 'model', '', ['hello']))
      .rejects.toThrow(/8 MiB/)
  })

  it('keeps repaired text in the legacy Ollama fallback', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => new Response(
      String(input).endsWith('/api/embed') ? '{}' : JSON.stringify({ embedding: [1, 0] }),
      { status: String(input).endsWith('/api/embed') ? 404 : 200, headers: { 'content-type': 'application/json' } },
    ))
    vi.stubGlobal('fetch', fetchMock)

    await expect(embedTexts('ollama', '', 'model', '', ['before\uD83Dafter📝'])).resolves.toEqual([[1, 0]])
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse(fetchMock.mock.calls[1]?.[1]?.body as string)).toEqual({ model: 'model', prompt: 'before\uFFFDafter📝' })
  })
})
