import { once } from 'node:events'
import { createServer, request } from 'node:http'
import type { Server, ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { knowledgeRoute } from '../src/knowledge/http.js'
import { PreviewError } from '../src/knowledge/source-reader.js'
import type { KnowledgeService } from '../src/knowledge/index.js'

// Use the wire bytes, not fetch(), which transparently decodes gzip.
let server: Server | undefined

it('validates bounded source requests and distinguishes large, busy and unsupported originals', async () => {
  const ref = { baseId: 'base', docId: 'doc', chunkId: 'chunk', title: 'Manual', rank: 1, index: 0,
    start: 2, end: 5, fingerprint: '1'.repeat(64) }
  const getSourceWindow = vi.fn(() => ({ passage: 'abc' }))
  const getSourcePage = vi.fn(() => { throw new PreviewError('preview_busy') })
  const getSourceText = vi.fn(() => ({ text: 'abc', total: 3, start: 0 }))
  const base = await serve({ getSourceWindow, getSourcePage, getSourceText })
  const post = (name: string, body: unknown) => fetch(base + '/documents/doc/' + name, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  for (const body of [null, {}, { ref: { ...ref, docId: 'other' } }, { ref: { ...ref, end: 1 } },
    { ref: { ...ref, start: .5 } }, { ref: { ...ref, fingerprint: 'short' } }, { ref, data: 'x'.repeat(8192) }]) {
    expect((await post('source', body)).status).toBe(400)
  }
  expect(getSourceWindow).not.toHaveBeenCalled()
  const read = await post('source', { ref })
  expect(read.status).toBe(200)
  expect(read.headers.get('cache-control')).toBe('private, no-store')
  expect(await read.json()).toEqual({ ok: true, value: { passage: 'abc' } })
  expect(getSourceWindow).toHaveBeenCalledWith(ref)
  for (const args of [{ from: -1 }, { before: 1.5 }, { before: 4, from: 2 }, { query: '  ' },
    { from: 2, query: 'a' }, { query: 'x'.repeat(161) }, { occurrence: 0 }, { query: 'x', occurrence: -2 },
    { ref: { ...ref, docId: 'other' } }, { data: 'x'.repeat(8192) }]) {
    expect((await post('source-text', { ref, ...args })).status).toBe(400)
  }
  expect(getSourceText).not.toHaveBeenCalled()
  const text = await post('source-text', { ref, query: 'abc', occurrence: -1 })
  expect(text.status).toBe(200)
  expect(text.headers.get('cache-control')).toBe('private, no-store')
  expect(getSourceText).toHaveBeenCalledWith(ref, { query: 'abc', occurrence: -1 })
  for (const page of [-1, 1.5, '1', null]) expect((await post('source-page', { ref, page })).status).toBe(400)
  expect(getSourcePage).not.toHaveBeenCalled()
  expect((await post('source-page', { ref, page: 0 })).status).toBe(429)
  expect(getSourcePage).toHaveBeenCalledWith(ref, 0, expect.any(AbortSignal))
  getSourcePage.mockImplementationOnce(() => { throw new PreviewError('preview_limit') })
  expect((await post('source-page', { ref })).status).toBe(413)
  getSourcePage.mockImplementationOnce(() => { throw new PreviewError('preview_unavailable') })
  expect((await post('source-page', { ref })).status).toBe(422)
})
async function serve(methods: Record<string, unknown>, inspect?: (response: ServerResponse) => void) {
  const route = knowledgeRoute({ whenReady: async () => {}, ...methods } as unknown as KnowledgeService)
  server = createServer((req, res) => {
    inspect?.(res)
    void route.handler(req, res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing HTTP listener')
  return `http://127.0.0.1:${address.port}/knowledge`
}

afterEach(async () => {
  if (!server) return
  const closed = once(server, 'close')
  server.close()
  server.closeAllConnections()
  await closed
  server = undefined
})

function start(url: string, encoding?: string, post?: unknown) {
  const req = request(url, {
    method: post === undefined ? 'GET' : 'POST',
    agent: false,
    headers: {
      ...(encoding === undefined ? {} : { 'Accept-Encoding': encoding }),
      ...(post === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
  })
  req.end(post === undefined ? undefined : JSON.stringify(post))
  return req
}

async function read(url: string, encoding?: string, post?: unknown) {
  const req = start(url, encoding, post)
  const [response] = await once(req, 'response')
  const frames: Buffer[] = []
  for await (const frame of response) frames.push(frame)
  return { status: response.statusCode, headers: response.headers, data: Buffer.concat(frames) }
}

function body(value: unknown) {
  return Buffer.from(JSON.stringify({ ok: true, value }))
}

describe('knowledge HTTP transport', () => {
  it('streams a 10k catalog with the same UTF-8 envelope in identity and gzip modes', async () => {
    const rows = Array.from({ length: 10_000 }, (_, index) => ({
      id: 'manual-' + index, baseId: 'library', sourceType: 'file',
      title: '年度资料 "v2" 📄 ' + index, fileName: '用户手册-' + index + '.pdf',
      embedded: true, status: 'completed', charCount: 24_000 + index,
      chunkCount: 42, updatedAt: 1_800_000_000_000 + index,
    }))
    const base = await serve({ listDocuments: () => rows })
    const url = base + '/bases/library/documents'
    const identity = await read(url)
    const zipped = await read(url, 'br, gZiP; q=0.8')
    for (const response of [identity, zipped]) {
      expect(response.status).toBe(200)
      expect(response.headers['cache-control']).toBe('private, no-store')
      expect(response.headers['content-type']).toBe('application/json')
      expect(response.headers.vary).toContain('Accept-Encoding')
    }
    expect(identity.headers['content-encoding']).toBeUndefined()
    expect(identity.data.equals(body(rows))).toBe(true)
    expect(zipped.headers['content-encoding']).toBe('gzip')
    expect(gunzipSync(zipped.data).equals(identity.data)).toBe(true)
    expect(zipped.data.length).toBeLessThan(identity.data.length)
    if (process.env.DSH_HTTP_BENCHMARK === '1') {
      console.info(JSON.stringify({ documents: rows.length, identityBytes: identity.data.length, gzipBytes: zipped.data.length }))
    }
  })

  it('preserves the requested chunk page, JSON escaping and compression exclusions', async () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({
      id: 'chunk-' + i, index: 300 + i, text: 'a\n"\\文本\t'.repeat(200), heading: undefined, spans: [null, undefined],
    }))
    const listChunks = vi.fn(() => rows)
    const base = await serve({ listChunks })
    const url = base + '/documents/doc%2Fid/chunks?limit=120&offset=300&includeEmbeddings=false'
    for (const encoding of ['gzip;q=0', 'br, gzip;q=0.000, *;q=1', 'br', 'gzip;q=2', 'gzip;q=0, gzip']) {
      const response = await read(url, encoding)
      expect(response.headers['content-encoding']).toBeUndefined()
      expect(response.data.equals(body(rows))).toBe(true)
    }
    for (const encoding of ['gzip', '*;q=1', 'gzip;q=1.0, *;q=0']) {
      const response = await read(url, encoding)
      expect(response.headers['content-encoding']).toBe('gzip')
      expect(gunzipSync(response.data).equals(body(rows))).toBe(true)
    }
    expect(listChunks).toHaveBeenCalledWith('doc/id', 120, 300, false)
  })

  it('leaves small arrays, configuration, raw files, other arrays, errors and echoed POST data uncompressed', async () => {
    const secret = 'test-token'.repeat(7000)
    const bytes = Buffer.from(secret)
    const base = await serve({
      listDocuments: (id: string) => id === 'bad' ? [1n] : [{ id }],
      listChunks: () => [],
      getConfig: () => ({ embeddingApiKey: secret }),
      getRawFile: () => ({ bytes, fileName: 'manual.pdf' }),
      listBases: () => [{ config: { embeddingApiKey: secret } }],
      search: (payload: { query: string }) => [{ ...payload, note: secret }],
    })
    const query = { query: 'echo this' }
    const cases: Array<[string, Buffer, unknown?]> = [
      ['/bases/tiny/documents', body([{ id: 'tiny' }])],
      ['/documents/id/chunks', body([])],
      ['/config', body({ embeddingApiKey: secret })],
      ['/bases', body([{ config: { embeddingApiKey: secret } }])],
      ['/documents/id/raw', bytes],
      ['/search', body([{ ...query, note: secret }]), query],
    ]
    for (const [path, expected, post] of cases) {
      const result = await read(base + path, 'gzip', post)
      expect(result.status).toBe(200)
      expect(result.headers['content-encoding']).toBeUndefined()
      expect(result.headers['cache-control']).toBe('private, no-store')
      expect(result.data.equals(expected)).toBe(true)
    }
    const error = await read(base + '/bases/bad/documents', 'gzip')
    expect(error.status).toBe(500)
    expect(error.headers['content-encoding']).toBeUndefined()
    expect(JSON.parse(error.data.toString()).ok).toBe(false)
  })

  it.each(['identity', 'gzip'])('stops producing %s records when the client disconnects', async encoding => {
    let count = 0
    let closed = false
    const item = { text: 'x'.repeat(8192) }
    const rows = Array(10_000).fill({ toJSON() { count++; return item } })
    const base = await serve({ listChunks: () => rows }, res => res.once('close', () => { closed = true }))
    const req = start(base + '/documents/id/chunks', encoding)
    const [response] = await once(req, 'response')
    response.pause()
    if (encoding === 'identity') {
      // Don't drain the client. Once the TCP buffers fill, serialization must
      // also pause instead of running all the way through the 80 MiB list.
      await vi.waitFor(async () => {
        const atStart = count
        await delay(25)
        expect(count).toBe(atStart)
      }, { timeout: 3000 })
    }
    response.destroy()
    await vi.waitFor(() => expect(closed).toBe(true))
    const atClose = count
    expect(atClose).toBeGreaterThan(0)
    expect(atClose).toBeLessThan(rows.length)
    await delay(20)
    expect(count).toBe(atClose)
  })

  it('closes a partial stream on late encoding errors and keeps the server usable', async () => {
    const base = await serve({ listChunks: () => [{ text: 'x'.repeat(65536) }, 1n], listBases: () => [] })
    await expect(read(base + '/documents/id/chunks', 'identity')).rejects.toThrow()
    expect((await read(base + '/bases')).status).toBe(200)
  })

  it('cancels just the disconnected search, including after its request body was fully read', async () => {
    const signals: AbortSignal[] = []
    let active = 0
    const base = await serve({
      search: async ({ query }: { query: string }, { signal }: { signal: AbortSignal }) => {
        signals.push(signal)
        if (query !== 'slow') return { active }
        active++
        try {
          await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
        } finally { active-- }
      },
    })
    const url = base + '/search'
    const slow = start(url, 'gzip', { query: 'slow' })
    slow.on('error', () => {}) // expected local reset
    await vi.waitFor(() => expect(active).toBe(1))
    const other = await read(url, 'gzip', { query: 'other' })
    expect(other.data.equals(body({ active: 1 }))).toBe(true)
    slow.destroy()
    await vi.waitFor(() => expect(active).toBe(0))
    expect(signals[0].aborted).toBe(true)
    expect(signals[1].aborted).toBe(false)
    const next = await read(url, 'gzip', { query: 'next' })
    expect(next.data.equals(body({ active: 0 }))).toBe(true)
    expect(signals[2].aborted).toBe(false)
  })

  it('lets an accepted write finish after its HTTP client has gone away', async () => {
    let release!: () => void
    const writing = new Promise<void>(resolve => { release = resolve })
    const committed: string[] = []
    const createBase = vi.fn(async ({ name }: { name: string }) => {
      await writing
      committed.push(name)
      return { id: name }
    })
    const base = await serve({ createBase })
    const client = start(base + '/bases', 'gzip', { name: 'example' })
    client.on('error', () => {})
    await vi.waitFor(() => expect(createBase).toHaveBeenCalledExactlyOnceWith({ name: 'example' }))
    client.destroy()
    await delay(20)
    release()
    await vi.waitFor(() => expect(committed).toEqual(['example']))
  })
})
