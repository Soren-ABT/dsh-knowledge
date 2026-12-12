import { afterEach, describe, expect, it, vi } from 'vitest'
import { FolderUpload } from '../src/ui/client/folder-upload.js'
import { KnowledgeApi } from '../src/ui/client/api.js'

const status = { mode: 'local' as const, signedIn: true, canConfigure: true, bootstrap: false }

function stubFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, value: status }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('lost move responses', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

  it.each([
    ['sync', (api: KnowledgeApi) => api.syncSharePoint('b')],
    ['replace', (api: KnowledgeApi) => api.addFileDocument('b', 'file.pdf', 'application/pdf', 'AA==', 'replace')],
    ['text', (api: KnowledgeApi) => api.addTextDocument('b', 'text', 'hello')],
    ['url', (api: KnowledgeApi) => api.addUrlDocument('b', 'https://example.org')],
    ['batch', (api: KnowledgeApi) => api.addFiles('b', [], 'replace')],
    ['default', (api: KnowledgeApi) => api.importFiles([], 'replace')],
  ] as const)('recovers %s after a timeout without a second POST', async (_, start) => {
    vi.useFakeTimers()
    const fetch = vi.fn()
      .mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
      .mockResolvedValueOnce(Response.json({ ok: true, value: { state: 'running' } }))
      .mockResolvedValueOnce(Response.json({ ok: true, value: { state: 'completed', result: { id: 'saved' } } }))
    vi.stubGlobal('fetch', fetch)
    const pending = start(new KnowledgeApi())
    await vi.advanceTimersByTimeAsync(2001)
    expect(await pending).toEqual({ id: 'saved' })
    const id = JSON.parse(fetch.mock.calls[0]![1].body).operationId
    expect(id).toMatch(/^[a-f0-9]{32}$/)
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'GET', 'GET'])
    expect(fetch.mock.calls[1]![0]).toBe('/knowledge/operations/' + id)
  })

  it.each([1, 3])('distinguishes the unconfirmed file from unsent siblings in a selection of %i', async count => {
    vi.useFakeTimers()
    const files = Array.from({ length: count }, (_, i) => ({ name: i + '.txt', webkitRelativePath: 'root/' + i + '.txt' }) as File)
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: true, value: { id: 'folder' } }))
      .mockRejectedValueOnce(new TypeError('lost reply'))
      .mockImplementation(async () => Response.json({ ok: true, value: { state: 'unknown' } }))
    vi.stubGlobal('fetch', fetch)
    const job = new FolderUpload('b', undefined, files)
    const pending = job.submit(new KnowledgeApi(), async () => 'YQ==', () => false)
    await vi.advanceTimersByTimeAsync(4001)
    expect(await pending).toMatchObject({ failed: 0, added: 0, uncertainFile: 'root/0.txt', unsent: count - 1 })
    expect(job.remaining).toBe(0)
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'POST', 'GET', 'GET', 'GET'])
  })

  it('waits for a pending source edit and reports partial publication without replaying it', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn()
      .mockRejectedValueOnce(new TypeError('lost response'))
      .mockResolvedValueOnce(Response.json({ ok: true, value: { state: 'running' } }))
      .mockResolvedValueOnce(Response.json({ ok: true, value: { state: 'failed', message: 'Source path saved. Partial scan.' } }))
    vi.stubGlobal('fetch', fetch)
    const check = expect(new KnowledgeApi().setBaseSourcePath('base', 'doc', '/folder')).rejects.toThrow('Partial scan')
    await vi.advanceTimersByTimeAsync(2001)
    await check
    const { operationId } = JSON.parse(fetch.mock.calls[0]![1].body)
    expect(fetch.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
      ['/knowledge/bases/base/source-path', 'POST'],
      ...Array(2).fill(['/knowledge/maintenance/' + operationId, 'GET']),
    ])
  })
})

describe('KnowledgeApi password setup', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('sends the first-run setup token with the password', async () => {
    const fetchMock = stubFetch()
    await new KnowledgeApi().setAdminPassword('a sufficiently long password', '  token-value  ')
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({
      password: 'a sufficiently long password',
      setupToken: 'token-value',
    })
  })

  it('omits an empty setup token', async () => {
    const fetchMock = stubFetch()
    await new KnowledgeApi().setAdminPassword('a sufficiently long password', '   ')
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({ password: 'a sufficiently long password' })
  })
})
