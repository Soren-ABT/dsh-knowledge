import { afterEach, describe, expect, it, vi } from 'vitest'
import { MaintenanceReceipts } from '../src/knowledge/maintenance-receipts.js'
import { ProcessingPausedError } from '../src/knowledge/processing-gate.js'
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
    ['rename', (api: KnowledgeApi) => api.renameDocument('doc', 'New name')],
    ['restore', (api: KnowledgeApi) => api.restoreBase('base', 'restored')],
    ['bulk', (api: KnowledgeApi) => api.reindexDocuments(['doc'])],
    ['path', (api: KnowledgeApi) => api.importFromPath('b', '/test')],
    ['sync', (api: KnowledgeApi) => api.syncSharePoint('b')],
    ['replace', (api: KnowledgeApi) => api.addFileDocument('b', 'file.pdf', 'application/pdf', 'AA==', 'replace')],
    ['text', (api: KnowledgeApi) => api.addTextDocument('b', 'text', 'hello')],
    ['url', (api: KnowledgeApi) => api.addUrlDocument('b', 'https://example.org')],
    ['batch', (api: KnowledgeApi) => api.addFiles('b', [], 'replace')],
    ['default', (api: KnowledgeApi) => api.importFiles([], 'replace')],
  ] as const)('recovers %s after a timeout without a second mutation', async (operation, start) => {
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
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual([operation === 'rename' ? 'PATCH' : 'POST', 'GET', 'GET'])
    expect(fetch.mock.calls[1]![0]).toBe('/knowledge/operations/' + id)
  })

  it('keeps a compact path result when the full listing exceeds the receipt budget', async () => {
    const receipts = new MaintenanceReceipts()
    const error = { action: 'failed', relativePath: 'b', kind: 'file', error: { code: 'io', message: 'unavailable' } }
    const items = [...Array(10_000).fill({ relativePath: 'a'.repeat(128), action: 'unchanged' }), error]
    const value = { kind: 'directory', imported: 0, errors: [{ file: 'b', error: 'unavailable' }],
      sync: { failed: 1, unchanged: 10_000, status: 'partial', items } }
    expect(await receipts.run('owner', 'id', async () => value, 'path')).toBe(value)
    expect(receipts.get('owner', 'id')).toEqual({ state: 'completed', result: { ...value, sync: { ...value.sync, items: [error] } } })
    expect(receipts.get('another', 'id')).toBeUndefined()
    await receipts.run('owner', 'bulk', async () => ({ items, failed: 1, reindexed: 10_000, skipped: 0 }), 'bulk')
    expect(receipts.get('owner', 'bulk')).toEqual({ state: 'completed', result: { items: [error], failed: 1, reindexed: 10_000, skipped: 0 } })
    await receipts.run('owner', 'copy', async () => ({ id: 'new', name: 'copy', config: {} }), 'restore')
    expect(receipts.get('owner', 'copy')).toEqual({ state: 'completed', result: { id: 'new', name: 'copy' } })
  })

  it.each(['directories', 'documents'])('retains the folder cursor after losing a pause reply for %s', async step => {
    const receipts = new MaintenanceReceipts()
    const file = { name: 'a.txt', webkitRelativePath: 'root/a.txt' } as File
    const job = new FolderUpload('b', undefined, [file])
    let paused = true
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === 'GET') return Response.json({ ok: true, value: receipts.get('owner', url.split('/').at(-1)!) })
      if (paused && url.endsWith('/' + step)) {
        const id = JSON.parse(String(init.body)).operationId
        await receipts.run('owner', id, async () => { throw new ProcessingPausedError() }).catch(() => {})
        throw new TypeError('lost reply')
      }
      return Response.json({ ok: true, value: { id: 'accepted' } })
    })
    vi.stubGlobal('fetch', fetch)
    const submit = () => job.submit(new KnowledgeApi(), async () => 'YQ==', () => false)
    expect(await submit()).toMatchObject({ failed: 0, added: 0, unsent: 0, uncertainFile: '' })
    expect(job.remaining).toBe(1)
    paused = false
    expect(await submit()).toMatchObject({ failed: 0, added: 1 })
    expect(job.remaining).toBe(0)
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/directories'))).toHaveLength(step === 'directories' ? 2 : 1)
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

  it('retains a base export operation across a sustained outage without resubmission', async () => {
    vi.useFakeTimers()
    const api = new KnowledgeApi()
    const fetch = vi.fn().mockRejectedValue(new TypeError('offline'))
    vi.stubGlobal('fetch', fetch)
    const failure = api.exportBase('b', '/archives', 'demo-export-0001').catch(reason => reason)
    await vi.advanceTimersByTimeAsync(4001)
    const { operationId } = await failure
    expect(operationId).toBe(JSON.parse(fetch.mock.calls[0]![1].body).operationId)
    fetch.mockResolvedValueOnce(Response.json({ ok: true, value: { state: 'completed', result: { path: '/archives/saved.tar.7z' } } }))
    expect(await api.followBaseExport(operationId)).toMatchObject({ path: '/archives/saved.tar.7z' })
    expect(fetch.mock.calls.at(-1)![0]).toBe('/knowledge/operations/' + operationId)
    expect(fetch.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1)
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

describe('KnowledgeApi processing', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('exposes the release phase and worker progress to typed callers', async () => {
    const fetch = stubFetch()
    fetch.mockResolvedValueOnce(Response.json({ ok: true, value: {
      paused: true, phase: 'released', active: { imports: 0, reindexes: 0, documents: 0 },
      waitingForSignIn: { jobs: 0, documents: 0 },
      embedding: { configured: 'auto', workers: false, lanes: [
        { device: 'GPU.1', backend: 'cuda', enabled: true, qualified: true, paused: true, pending: 0, completed: 125 },
      ] },
    } }))
    const state = await new KnowledgeApi().getProcessingStatus()
    expect(state.phase).toBe('released')
    expect(state.embedding.lanes?.find(lane => lane.device === 'GPU.1')?.completed).toBe(125)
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
