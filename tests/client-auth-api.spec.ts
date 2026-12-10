import { afterEach, describe, expect, it, vi } from 'vitest'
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
